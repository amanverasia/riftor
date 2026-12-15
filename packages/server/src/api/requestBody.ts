/** Data from outside that can't be used. The message names the field and is safe to show. */
export class InvalidBodyError extends Error {}

/**
 * Returns a value if it fits, and otherwise throws an `InvalidBodyError` about the field `name`.
 * Only sees values that were sent: `fields` leaves out missing ones.
 */
interface Check<T> {
  (value: unknown, name: string): T;
  /** Whether the field has to be there. */
  readonly required?: true;
  /** Whether the check also gets `null`, which otherwise means the same as leaving the field out. */
  readonly takesNull?: true;
}
type RequiredCheck<T> = Check<T> & { readonly required: true };

type Shape = Readonly<Record<string, Check<unknown>>>;
type RequiredKeys<S extends Shape> = { [K in keyof S]: S[K] extends RequiredCheck<unknown> ? K : never }[keyof S];
type Fields<S extends Shape> =
  & { [K in RequiredKeys<S>]: ReturnType<S[K]> }
  & { [K in Exclude<keyof S, RequiredKeys<S>>]?: ReturnType<S[K]> };

function fail(name: string, problem: string): never {
  throw new InvalidBodyError(`${name} ${problem}`);
}

export const text: Check<string> = (value, name) =>
  typeof value === "string" ? value : fail(name, "must be a string");

/** For values such as a CVSS score, which are easily sent as a number. */
export const textOrNumber: Check<string> = (value, name) =>
  typeof value === "number" ? String(value) : text(value, name);

export const flag: Check<boolean> = (value, name) =>
  typeof value === "boolean" ? value : fail(name, "must be true or false");

export const number: Check<number> = (value, name) =>
  typeof value === "number" && Number.isFinite(value) ? value : fail(name, "must be a number");

export const positiveNumber: Check<number> = (value, name) =>
  typeof value === "number" && Number.isFinite(value) && value > 0 ? value : fail(name, "must be a positive number");

export const port: Check<number> = (value, name) =>
  Number.isInteger(value) && Number(value) >= 1 && Number(value) <= 65_535
    ? Number(value)
    : fail(name, "must be a port number from 1 to 65535");

export const object: Check<Record<string, unknown>> = (value, name) =>
  value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : fail(name, "must be a JSON object");

export function oneOf<const T extends string>(allowed: readonly T[]): Check<T> {
  return (value, name) => allowed.find((option) => option === value) ?? fail(name, `must be one of: ${allowed.join(", ")}`);
}

export function list<T>(check: Check<T>): Check<T[]> {
  return (value, name) =>
    Array.isArray(value) ? value.map((item, index) => check(item, `${name}[${index}]`)) : fail(name, "must be a list");
}

/** An object with these fields. Leaves out all others. */
export function fields<S extends Shape>(shape: S): Check<Fields<S>> {
  return (value, name) => {
    const given = object(value, name || "The body");
    const result: Record<string, unknown> = {};
    for (const [key, check] of Object.entries(shape)) {
      const path = name ? `${name}.${key}` : key;
      if (given[key] === undefined || (given[key] === null && !check.takesNull)) {
        if (check.required) fail(path, "is required");
        continue;
      }
      result[key] = check(given[key], path);
    }
    return result as Fields<S>;
  };
}

export function required<T>(check: Check<T>): RequiredCheck<T> {
  return Object.assign((value: unknown, name: string) => check(value, name), { ...check, required: true as const });
}

/** Text that must be there and not be blank. */
export const requiredText = required<string>((value, name) =>
  text(value, name).trim() ? (value as string) : fail(name, "is required"));

/** For fields where `null` has a meaning of its own, such as removing a value. */
export function orNull<T>(check: Check<T>): Check<T | null> {
  return Object.assign(
    (value: unknown, name: string) => (value === null ? null : check(value, name)),
    { takesNull: true as const },
  );
}

/** For fields where a `null` sent by mistake must not be taken for the default. */
export function notNull<T>(check: Check<T>): Check<T> {
  return Object.assign((value: unknown, name: string) => check(value, name), { takesNull: true as const });
}

/** The body as JSON, whatever it contains. No body at all counts as an empty object. */
export async function readJson(req: Request): Promise<unknown> {
  try {
    const body = await req.text();
    return body.trim() ? JSON.parse(body) : {};
  } catch {
    throw new InvalidBodyError("The body is not valid JSON");
  }
}

/** The listed fields of the body. A request with anything unusable in them is answered with a 400. */
export async function readBody<S extends Shape>(req: Request, shape: S): Promise<Fields<S>> {
  return fields(shape)(await readJson(req), "");
}
