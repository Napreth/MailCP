import { SearchPageLimit } from "../domain/errors.ts";

export class SearchBudget {
  readonly db: D1Database;
  readonly used = { d1: 0, external: 0 };
  // Leave room under the Free plan's 50 calls for authorization and job bookkeeping.
  private readonly d1Limit: number;
  // Keep headroom below the separate limit of 50 external subrequests.
  private readonly externalLimit: number;

  readonly spendExternal = (calls = 1) => {
    if (!this.hasExternal(calls)) throw new SearchPageLimit();
    this.used.external += calls;
  };

  readonly fetch: typeof fetch = async (input, init) => {
    this.spendExternal();
    return fetch(input, init);
  };

  hasExternal(calls: number) {
    return this.used.external + calls <= this.externalLimit;
  }

  hasD1(calls: number) {
    return this.used.d1 + calls <= this.d1Limit;
  }

  constructor(db: D1Database, d1Limit = 40, externalLimit = 48) {
    this.d1Limit = d1Limit;
    this.externalLimit = externalLimit;
    const originals = new WeakMap<D1PreparedStatement, D1PreparedStatement>();
    const track = (statement: D1PreparedStatement): D1PreparedStatement => {
      const tracked = new Proxy(statement, { get: (target, key) => {
        if (key === "bind") return (...args: unknown[]) => track(target.bind(...args));
        const member = Reflect.get(target, key, target);
        if (key === "first" || key === "all" || key === "run" || key === "raw") {
          return async (...args: unknown[]) => {
            this.consume();
            return Reflect.apply(member, target, args);
          };
        }
        return member;
      } });
      originals.set(tracked, statement);
      return tracked;
    };
    const wrap = (binding: D1Database | D1DatabaseSession) => ({
      prepare: (sql: string) => track(binding.prepare(sql)),
      batch: async <T>(statements: D1PreparedStatement[]) => {
        this.consume();
        return binding.batch<T>(statements.map(statement => originals.get(statement) ?? statement));
      },
    });
    this.db = {
      ...wrap(db),
      exec: async sql => {
        this.consume();
        return db.exec(sql);
      },
      withSession: constraint => {
        const session = db.withSession(constraint);
        return { ...wrap(session), getBookmark: () => session.getBookmark() };
      },
      dump: async () => {
        this.consume();
        return db.dump();
      },
    };
  }

  require(calls = 1, externalCalls = 0) {
    if (!this.hasD1(calls) || !this.hasExternal(externalCalls)) throw new SearchPageLimit();
  }

  private consume() {
    this.require();
    this.used.d1++;
  }
}
