/** App-local field aliases scoped to exact registered schema identities.
 * Field values, cursor bytes, and key values remain opaque. The client applies them
 * around each generated `read` and `write` call; `brain raw` applies them on those routes.
 */
export type FieldAliasProfiles = Record<string, Record<string, string>>;
type ObjectValue = Record<string, unknown>;
const dataRoute = /^\/app\/v6\/(?:read|write)(?:[?#]|$)/;
/** True for the two data routes whose bodies carry field names. */
export function isFieldDataRoute(path: string): boolean {
  return dataRoute.test(path);
}
function object(value: unknown): ObjectValue | null {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as ObjectValue : null;
}
function profile(value: ObjectValue, profiles: FieldAliasProfiles): Record<string, string> | undefined {
  const id = value.schema;
  return typeof id === "string" && Object.hasOwn(profiles, id) ? profiles[id] : undefined;
}
function rename(name: string, aliases: Record<string, string>, strict: boolean): string {
  const [root, ...path] = name.split(".");
  const target = root && Object.hasOwn(aliases, root) ? aliases[root] : undefined;
  if (target) return [target, ...path].join(".");
  if (strict && !Object.values(aliases).includes(root ?? "")) throw new Error(`Unmapped local field ${name}`);
  return name;
}
function renameObject(value: ObjectValue, aliases: Record<string,string>, strict: boolean): ObjectValue {
  const names = new Set<string>();
  return Object.fromEntries(Object.entries(value).map(([name, item]) => {
    const target = rename(name, aliases, strict);
    if (names.has(target)) throw new Error(`Field alias collision at ${target}`);
    names.add(target);
    return [target, item];
  }));
}
// A WriteRequest carries field names only in each mutation's `record`. A ReadRequest names none.
function encodeItem(input: unknown, profiles: FieldAliasProfiles): unknown {
  const value = object(input);
  if (!value || !Array.isArray(value.mutations)) return input;
  return { ...value, mutations: value.mutations.map((item) => {
    const mutation = object(item);
    const aliases = mutation ? profile(mutation, profiles) : undefined;
    const record = mutation ? object(mutation.record) : null;
    return mutation && aliases && record ? { ...mutation, record: renameObject(record, aliases, true) } : item;
  }) };
}
// A ReadReply carries field names only in `results[].records[].record`.
function decodeItem(input: unknown, aliases?: Record<string,string>): unknown {
  const page = object(input);
  if (!page || !aliases || !Array.isArray(page.records)) return input;
  const inverse = Object.fromEntries(Object.entries(aliases).map(([local, canonical]) => [canonical, local]));
  return { ...page, records: page.records.map((item) => {
    const entry = object(item);
    const record = entry ? object(entry.record) : null;
    return entry && record ? { ...entry, record: renameObject(record, inverse, false) } : item;
  }) };
}
export function encodeFieldRequest<T>(body: T, profiles: FieldAliasProfiles = {}): T {
  return encodeItem(body, profiles) as T;
}
export function decodeFieldReply<T>(request: unknown, reply: T, profiles: FieldAliasProfiles = {}): T {
  const input = object(request);
  const output = object(reply);
  if (input && Array.isArray(input.reads) && output && Array.isArray(output.results)) {
    return { ...output, results: output.results.map((item, index) => {
      const read = object((input.reads as unknown[])[index]);
      return decodeItem(item, read ? profile(read, profiles) : undefined);
    }) } as T;
  }
  return reply;
}
export function parseFieldAliases(input: unknown): FieldAliasProfiles | undefined {
  if (input === undefined) return undefined;
  const value = object(input);
  if (!value) throw new Error("Invalid schema field aliases in config");
  const output: FieldAliasProfiles = {};
  for (const [schema, fields] of Object.entries(value)) {
    const aliases = object(fields);
    if (!schema || !aliases || Object.values(aliases).some((name) => typeof name !== "string" || !/^[a-z][a-z0-9]*(?:_[a-z0-9]+)+$/.test(name))) {
      throw new Error("Invalid canonical field alias in config");
    }
    const entries = Object.entries(aliases) as [string,string][];
    if (new Set(entries.map(([,name]) => name)).size !== entries.length) throw new Error("Duplicate canonical field aliases in config");
    Object.defineProperty(output, schema, {value:Object.fromEntries(entries),enumerable:true});
  }
  return output;
}
