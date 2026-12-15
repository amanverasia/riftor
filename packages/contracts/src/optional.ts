/**
 * `T`, but its optional properties may also be `undefined`. Use it for what a function
 * accepts, so that callers can pass on a value that may be missing.
 */
export type Loose<T> = {
  [K in keyof T]: Partial<Pick<T, K>> extends Pick<T, K> ? T[K] | undefined : T[K];
};

/**
 * Copy `value` without the properties that are `undefined`. Use it to build records: in
 * `{ ...defaults, ...record }`, an `undefined` would replace the default.
 */
export function omitUndefined<T extends object>(value: Loose<T>): T {
  const result: Partial<Loose<T>> = {};
  for (const key in value) if (value[key] !== undefined) result[key] = value[key];
  return result as T;
}
