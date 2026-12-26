import { SearchPageLimit } from "../domain/errors.ts";
import { meteredStatements } from "./d1-statements.ts";

export class SearchBudget {
  readonly db: D1Database;
  readonly used = { d1: 0, external: 0 };
  // Reserve room within MailCP's conservative 50-call budget for authorization and job bookkeeping.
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
    const wrap = meteredStatements(async send => {
      this.consume();
      return send();
    });
    this.db = {
      ...wrap(db),
      exec: async sql => {
        this.consume();
        return db.exec(sql);
      },
      withSession: (...args) => {
        const session = db.withSession(...args);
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
