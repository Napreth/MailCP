type Statements = Pick<D1Database, "prepare" | "batch">;

// A binding and its sessions share one map. Nested meters each unwrap just
// their own statements before passing a batch to the next binding.
export function meteredStatements(execute: <T>(send: () => Promise<T>) => Promise<T>) {
  const originals = new WeakMap<D1PreparedStatement, D1PreparedStatement>();
  function track(statement: D1PreparedStatement): D1PreparedStatement {
    const wrapped = new Proxy(statement, {
      get(target, key) {
        if (key === "bind") return (...args: unknown[]) => track(target.bind(...args));
        if (key === "first" || key === "all" || key === "run" || key === "raw") {
          return (...args: unknown[]) => execute(() => Reflect.apply(target[key], target, args));
        }
        return Reflect.get(target, key, target);
      },
    });
    originals.set(wrapped, statement);
    return wrapped;
  }
  return (db: Statements): Statements => ({
    prepare: sql => track(db.prepare(sql)),
    batch: <T>(statements: D1PreparedStatement[]) =>
      execute(() => db.batch<T>(statements.map(statement => originals.get(statement) ?? statement))),
  });
}
