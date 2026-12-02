"""Exercise an org-bound app socket while leaving the app binaries untouched."""

import http.client
from http.server import BaseHTTPRequestHandler
import json
import os
import socket
import socketserver
import sys

RECORD_LISTS = {"/v1/read": "reads", "/v1/write": "mutations"}
DATABASE_ACTIONS = {"schemas", "heads", "relays", "grants", "write_status"}
FORWARDED_HEADERS = {
    "content-type", "idempotency-key", "x-lastdb-app", "x-lastdb-client", "x-lastdb-request-id",
}


def select_database(item, database):
    if not isinstance(item, dict):
        raise ValueError("expected an app API object")
    if item.get("database") not in (None, database):
        raise ValueError("request names a different database than this org socket")
    return {**item, "database": database}


def request_body(path, data, database):
    body = json.loads(data)
    if not isinstance(body, dict):
        raise ValueError("expected an app API request")
    if path in RECORD_LISTS:
        name = RECORD_LISTS[path]
        items = body.get(name)
        if not isinstance(items, list):
            raise ValueError(f"{name} must be a list")
        body[name] = [select_database(item, database) for item in items]
    elif path == "/v1/x/changes" or (
        path == "/v1/x/databases" and body.get("action") in DATABASE_ACTIONS
    ):
        body = select_database(body, database)
    else:
        raise ValueError("operation is outside the single-database spike")
    return json.dumps(body, ensure_ascii=False).encode()


class Upstream(http.client.HTTPConnection):
    def __init__(self, path):
        super().__init__("localhost", timeout=45)
        self.socket_path = path

    def connect(self):
        self.sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        self.sock.settimeout(self.timeout)
        self.sock.connect(self.socket_path)


class AppRequest(BaseHTTPRequestHandler):
    def reply(self, status, data, headers):
        self.send_response(status)
        for name, value in headers:
            if name.lower() in {"content-type", "retry-after", "x-lastdb-request-id"}:
                self.send_header(name, value)
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def error(self, status, code, message):
        data = json.dumps({"error": {"code": code, "message": message}}).encode()
        self.reply(status, data, [("Content-Type", "application/json")])

    def forward(self, body=None):
        connection = Upstream(self.server.upstream)
        try:
            headers = {name: value for name, value in self.headers.items() if name.lower() in FORWARDED_HEADERS}
            connection.request(self.command, self.path, body=body, headers=headers)
            response = connection.getresponse()
            data = response.read()
        except (OSError, http.client.HTTPException):
            self.error(502, "busy", "the app socket could not be reached")
        else:
            self.reply(response.status, data, response.getheaders())
        finally:
            connection.close()

    def do_GET(self):
        self.forward()

    def do_POST(self):
        try:
            length = int(self.headers.get("Content-Length", "0"))
            if length <= 0:
                raise ValueError("expected an app API request body")
            body = request_body(self.path, self.rfile.read(length), self.server.database)
        except ValueError as error:
            self.error(400, "invalid_request", str(error))
            return
        self.forward(body)

    def log_message(self, *_args):
        # The caller's normal errors and the CI summary are the evidence.
        pass


class OrgSocket(socketserver.ThreadingUnixStreamServer):
    daemon_threads = True

    def __init__(self, path, upstream, database):
        self.upstream = upstream
        self.database = database
        super().__init__(path, AppRequest)


if __name__ == "__main__":
    org_socket, app_socket, database_id = sys.argv[1:]
    os.umask(0o077)
    with OrgSocket(org_socket, app_socket, database_id) as server:
        server.serve_forever()
