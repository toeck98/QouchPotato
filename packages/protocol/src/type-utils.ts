/** `true` if `A` and `B` are mutually assignable (used for compile-time schema ↔ interface drift guards). */
export type Equals<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;

export type DeepReadonly<T> = T extends readonly unknown[]
  ? T
  : T extends object
    ? { readonly [K in keyof T]: DeepReadonly<T[K]> }
    : T;

export type DeepPartial<T> = T extends readonly unknown[]
  ? T
  : T extends object
    ? { [K in keyof T]?: DeepPartial<T[K]> }
    : T;
