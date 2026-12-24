import { accountAllows, type AccountRecord, type Credential } from "../domain/account.ts";
import { MailcpError, SyncWriteDeferred, invalid, missing, searchPageLimit, unsupported, upstreamError } from "../domain/errors.ts";
import type { Folder, Message, Warning } from "../domain/model.ts";
import { freshDirectory, type FolderDirectory, type MailProvider, type MailRead, type ProviderContext } from "../domain/provider.ts";
import { References, type Ref, type RefKind } from "../domain/references.ts";
import { intersectRecipientPolicies } from "../domain/recipient-policy.ts";
import { allowsFolders, type Access, type ClientPermission, type FolderPermission, type FolderRule, type GrantIdentity, type ResolvedFolderRule, type Scope } from "../domain/scopes.ts";
import type { ResourceEnv } from "../env.ts";
import { activeGrant } from "../auth/grants.ts";
import { CredentialRefreshDeferred, Credentials } from "../credentials/credentials.ts";
import { capability, requireUpstreamScopes } from "../providers/capabilities.ts";
import { Gmail, GmailDraftIndex } from "../providers/gmail.ts";
import { Graph, type GraphStats } from "../providers/graph.ts";
import { Imap } from "../providers/imap.ts";
import { Outlook } from "../providers/outlook.ts";
import { Accounts, currentAccountVersion, type StoredCredential } from "../storage/accounts.ts";
import { OutlookMailbox, type OutlookRequestKind } from "../storage/outlook.ts";
import { SearchBudget } from "../storage/search-budget.ts";

interface QuotaReservation { pending?: Promise<void> }
interface Adapter { mail: MailProvider; token?: string }
interface FolderResolutionOptions { refreshRoles?: boolean; refreshNames?: boolean }

export class Context {
  readonly env: ResourceEnv;
  readonly access: Access;
  readonly trace: string;
  readonly accounts: Accounts;
  readonly refs: References;
  readonly graphStats: GraphStats;
  remainingDraftRequests?: () => number;
  private readonly credentials: Credentials;
  private synchronousCredentials?: ReadonlyMap<string, Credential>;
  private syncDraftIndexes?: ReadonlyMap<string, GmailDraftIndex>;
  private syncBudget?: SearchBudget;
  private meterMail = false;
  private search?: {
    budget: SearchBudget;
    accounts: Accounts;
    credentials: Credentials;
    prefetched: ReadonlyMap<string, { stored?: StoredCredential }>;
  };
  private deferRefresh = false;
  private readonly adapters = new Map<string, Adapter>();
  private readonly opening = new Map<string, Promise<Adapter>>();
  private readonly readReservations = new Map<string, Promise<void>>();
  private readonly resolvedRules = new Map<string, ResolvedFolderRule[]>();
  private readonly knownFolderNames = new Map<string, string | null>();
  private readonly outlookReads = new Map<string, QuotaReservation & { units: number }>();
  private outlookWrite?: QuotaReservation & { accountId: string };

  constructor(env: ResourceEnv, access: Access, trace: string = crypto.randomUUID(), readonly workflow = false,
    submittedCursor?: { value: string; at: number }, graphStats?: GraphStats) {
    this.env = env;
    this.access = access;
    this.trace = trace;
    this.graphStats = graphStats ?? { traceId: trace, requests: 0, batchSubrequests: 0, retries: 0, deferred: 0, statuses: {} };
    this.accounts = new Accounts(env);
    this.refs = new References(env.SIGNING_KEY, submittedCursor);
    this.credentials = new Credentials(env, this.accounts);
  }

  static async job(env: ResourceEnv, identity: GrantIdentity, tokenScopes: readonly string[]) {
    const accounts = new Accounts(env);
    const access = await accounts.access(identity, undefined, tokenScopes);
    if (!access.oauthGrantRef || !await activeGrant(env, identity.userId, access.oauthGrantRef)) {
      throw new MailcpError("PERMISSION_DENIED", "The client authorization expired or was revoked.");
    }
    return new Context(env, access, crypto.randomUUID(), true);
  }

  async refresh(...reservedReadAccounts: string[]) {
    const { userId, grantId, version, tokenScopes } = this.access;
    const access = await this.accounts.access({ userId, grantId, version }, undefined, tokenScopes);
    const fresh = new Context(this.env, access, this.trace, this.workflow, undefined, this.graphStats);
    fresh.synchronousCredentials = this.synchronousCredentials;
    fresh.syncDraftIndexes = this.syncDraftIndexes;
    fresh.syncBudget = this.syncBudget;
    fresh.meterMail = this.meterMail;
    fresh.remainingDraftRequests = this.remainingDraftRequests;
    fresh.deferRefresh = this.deferRefresh;
    for (const reservedReadAccount of reservedReadAccounts) {
      const reservation = this.readReservations.get(reservedReadAccount);
      if (reservation) fresh.readReservations.set(reservedReadAccount, reservation);
      const read = this.outlookReads.get(reservedReadAccount);
      if (read?.pending) fresh.outlookReads.set(reservedReadAccount, read);
    }
    return fresh;
  }

  async prepareSyncCredentials(accounts: readonly AccountRecord[], queries: number,
    { graphQueries, graphRequests, meterMail }: { graphQueries?: number; graphRequests?: number; meterMail?: boolean } = {}) {
    this.synchronousCredentials = await this.credentials.prepareForSync(accounts, queries);
    if (this.synchronousCredentials && graphRequests !== undefined) {
      this.syncDraftIndexes = new Map(accounts.filter(a => a.provider === "gmail")
        .map(a => [`${a.id}:${a.auth_version}`, new GmailDraftIndex()]));
    }
    if (this.synchronousCredentials && (graphQueries !== undefined || meterMail)) {
      this.syncBudget = new SearchBudget(this.env.DB, graphQueries, graphRequests);
      this.meterMail = Boolean(meterMail);
    }
    return this.synchronousCredentials !== undefined;
  }

  async prepareSearchCredentials(accounts: readonly AccountRecord[], d1Limit?: number, externalLimit?: number) {
    if (this.synchronousCredentials) return;
    const active = accounts.filter(account => account.status === "active");
    if (!active.length) return;
    const budget = this.search?.budget ?? new SearchBudget(this.env.DB, d1Limit, externalLimit);
    const env = { ...this.env, DB: budget.db };
    const storage = new Accounts(env);
    const stored = await storage.storedMany(active.map(account => account.id));
    this.search = { budget, accounts: storage, credentials: new Credentials(env, storage, budget), prefetched: new Map(active.map(account => [
      `${account.id}:${account.auth_version}`, { stored: stored.get(account.id) },
    ])) };
  }

  async finishSearch() {
    // Resealing a readable credential can wait for a later request if the page used its budget.
    await this.search?.credentials.finishSearch().catch(() => {});
  }

  hasSearchExternalRoom(calls: number) {
    return this.search?.budget.hasExternal(calls) ?? true;
  }

  get searchUsage() {
    return this.search?.budget.used;
  }

  deferCredentialRefresh() { this.deferRefresh = true; }

  async require(id: string, scopes: readonly Scope[], active = true) {
    const account = await this.accounts.require(this.access, id, scopes, active);
    if (active) requireUpstreamScopes(account, scopes);
    return account;
  }

  async readResultAccounts(ids: readonly string[], includeInactive: boolean) {
    const readable = ids.filter(id => this.access.scopes.get(id)?.has("mail.read"));
    if (!readable.length) return [];
    const accounts = await this.accounts.byIds(this.access.userId, readable);
    return accounts.filter(account => {
      if (account.status === "disabled" || !accountAllows(account.settings, "mail.read")) return false;
      if (account.status !== "active") return includeInactive;
      return currentAccountVersion(this.access, account) && ["native", "mapped"].includes(capability(account, "mail.read"));
    });
  }

  // The supplied accounts have already passed the caller's mail.read and version checks.
  // An absent key means we ran out of budget before checking that reference.
  async checkMessageReferences(accounts: readonly AccountRecord[], ids: readonly string[],
    mode: "create" | "page" | "result", warnings?: Warning[]) {
    const checked = new Map<string, boolean>();
    const byAccount = new Map(accounts.map(account => [account.id, account]));
    const entries = [...new Set(ids)].map(id => ({ id, ref: this.parse(id, "message") }));
    const groups = Map.groupBy(entries, entry => entry.ref.account);
    const restricted = accounts.filter(account => groups.has(account.id) && this.folderRules(account, "read").length);
    try {
      if (restricted.length) await this.prepareSearchCredentials(restricted, 30);
      for (const [accountId, group] of groups) {
        const account = byAccount.get(accountId);
        if (!account || !this.folderRules(account, "read").length) {
          if (!account && mode === "create") this.folderDenied();
          for (const { id } of group) checked.set(id, Boolean(account));
          continue;
        }
        await this.mail(account, async provider => {
          const messages = await provider.messageMemberships(group.map(entry => entry.ref), mode !== "create");
          const memberships = messages.map(message => message && this.folderIds(account, message, true));
          const rules = await this.messageReadRules(account, provider, memberships.flatMap(ids => ids ? [ids] : []));
          for (const [i, { id }] of group.entries()) {
            const folders = memberships[i];
            if (mode === "create") {
              if (!folders) missing();
              this.requireFolders(rules, folders, false);
            }
            checked.set(id, !!folders && allowsFolders(rules, folders));
          }
        }).catch(error => {
          if (searchPageLimit(error) || !warnings) throw error;
          const { code, message } = upstreamError(error);
          warnings.push({ code, message, account_id: accountId });
          for (const { id } of group) checked.set(id, false);
        });
      }
    } catch (error) {
      if (!searchPageLimit(error)) throw error;
      if (mode !== "page" || !checked.size) {
        throw new MailcpError("SEARCH_INCOMPLETE", "The message permission checks exceed the request budget. Request fewer messages.");
      }
    } finally {
      if (restricted.length) await this.finishSearch();
    }
    return checked;
  }

  async allowed(ids: string[] | undefined, scope: Scope, active = true) {
    const requested = ids ?? [...this.access.scopes].filter(([, allowed]) => allowed.has(scope)).map(([id]) => id);
    if (requested.length > 100) invalid("Select fewer accounts.");
    const scopes = [scope];
    const requirements = [...new Set(requested)].sort().map(accountId => ({ accountId, scopes }));
    const accounts = await this.accounts.requireMany(this.access, requirements, active);
    if (active) for (const account of accounts) requireUpstreamScopes(account, scopes);
    return accounts;
  }

  folderRules(account: AccountRecord, permission: FolderPermission) {
    const accountRule = account.settings.policy?.folders[permission];
    const clientRule = this.access.folderRules?.get(account.id)?.[permission];
    return [accountRule, clientRule].flatMap(rule => rule ? [rule] : []);
  }

  needsConfirmation(accountId: string, group: ClientPermission) {
    return !!(this.access.accountActions?.get(accountId)?.confirm.includes(group)
      || this.access.actionRules?.get(accountId)?.confirm.includes(group));
  }

  sendPolicy(account: AccountRecord) {
    return intersectRecipientPolicies(account.settings.policy?.actions.send, this.access.actionRules?.get(account.id)?.send);
  }

  folderIds(account: AccountRecord, message: Pick<Message, "folder_ids">, includeArchive = false) {
    const ids = message.folder_ids;
    if (account.provider !== "gmail" || (!includeArchive && ids.length)) return ids;
    const nonArchive = ["INBOX", "TRASH", "SPAM", "DRAFT"].map(folder => this.refs.id(account.id, "folder", folder));
    return ids.some(id => nonArchive.includes(id)) ? ids : [...ids, this.refs.id(account.id, "folder", "@archive")];
  }

  async resolvedFolderRule(account: AccountRecord, permission: FolderPermission, directory: FolderDirectory, candidates: readonly string[],
    options?: FolderResolutionOptions) {
    const [check] = await this.resolveFolderChecks(account, directory, [{ permission, ids: candidates }], options);
    return check.rules;
  }

  async messageReadRules(account: AccountRecord, directory: FolderDirectory, memberships: readonly (readonly string[])[],
    options?: FolderResolutionOptions) {
    const [check] = await this.resolveFolderChecks(account, directory, [{ permission: "read", memberships }], options);
    return check.rules;
  }

  async resolveFolderChecks(account: AccountRecord, directory: FolderDirectory,
    checks: readonly ({ permission: FolderPermission; ids: readonly string[] }
      | { permission: "read"; memberships: readonly (readonly string[])[] })[],
    { refreshRoles, refreshNames }: FolderResolutionOptions = {}) {
    const plans = [];
    const lookup = new Set<string>();
    for (const check of checks) {
      const { permission } = check;
      const rules = this.folderRules(account, permission);
      const key = `${account.id}:${account.auth_version}:${permission}`;
      if (refreshRoles) this.resolvedRules.delete(key);
      const resolved = await this.resolveFolderIds(key, account, rules, directory);
      // An ID or role match settles only that rule. Other policies may still need the name.
      const nameIds = new Set<string>();
      if (rules.some(rule => rule.names?.length) && !resolved.some(rule => rule.missingRoles)) {
        const grouped = "memberships" in check;
        for (const ids of grouped ? check.memberships : [check.ids]) {
          // A single common label satisfies every allow rule for this message.
          // Exclusions still apply to every label, including other labels on the same message.
          const allowedById = grouped && ids.some(id => resolved.every(rule => rule.mode !== "only" || rule.ids.has(id)));
          for (const id of ids) {
            if (!rules.some((rule, index) => rule.names?.length && (!allowedById || rule.mode === "except")
              && !resolved[index].ids.has(id))) continue;
            nameIds.add(id);
            if (refreshNames || !this.knownFolderNames.has(id)) lookup.add(id);
          }
        }
      }
      plans.push({ rules, resolved, nameIds });
    }
    if (lookup.size) {
      const refs = [...lookup].map(id => this.parse(id, "folder", account.id));
      const fetched = await directory.folderNames(refs, refreshNames);
      for (const id of lookup) this.knownFolderNames.set(id, fetched.get(id)?.normalize("NFC") ?? null);
    }
    return plans.map(({ rules, resolved, nameIds }) => ({
      nameIds,
      rules: !rules.length ? undefined : !nameIds.size ? resolved
        : resolved.map((rule, index) => this.matchFolderNames(rule, rules[index].names, nameIds)),
    }));
  }

  private async resolveFolderIds(key: string, account: AccountRecord, rules: FolderRule[], directory: FolderDirectory) {
    if (!rules.length) return [];
    const cached = this.resolvedRules.get(key);
    if (cached) return cached;
    // Gmail and Graph return one ID per available role in request order. Never
    // assign a partial list by position: a missing role disables the permission.
    const requested = account.provider === "imap" ? [] : [...new Set(rules.flatMap(rule => rule.roles ?? []))];
    const matched = requested.length ? await directory.folderIdsForRoles(requested) : [];
    const roleIds = matched.length === requested.length ? new Map(requested.map((role, i) => [role, matched[i]])) : undefined;
    const checks: ResolvedFolderRule[] = [];
    for (const rule of rules) {
      const roles = rule.roles ?? [];
      const ids = new Set(rule.folders.map(folder => folder.id));
      const resolved: ResolvedFolderRule = { mode: rule.mode, ids };
      if (roles.length && account.provider === "imap") {
        const resolution = await directory.resolveRoleFolders?.(roles);
        resolved.missingRoles = !resolution?.complete;
        if (rule.mode === "except") resolved.isKnownRoleFolder = resolution?.isKnown;
        for (const id of resolution?.confirmed ?? []) ids.add(id);
      } else if (roles.length) {
        resolved.missingRoles = !roleIds;
        if (roleIds) for (const role of roles) ids.add(roleIds.get(role)!);
      }
      checks.push(resolved);
    }
    this.resolvedRules.set(key, checks);
    return checks;
  }

  private matchFolderNames(resolved: ResolvedFolderRule, names: string[] | undefined, candidates: ReadonlySet<string>) {
    if (!names?.length) return resolved;
    const requested = new Set(names);
    const ids = new Set(resolved.ids);
    const unresolved = new Set<string>();
    for (const id of candidates) {
      if (ids.has(id)) continue;
      const name = this.knownFolderNames.get(id);
      if (name == null) unresolved.add(id);
      else if (requested.has(name)) ids.add(id);
    }
    return { ...resolved, ids, unresolved };
  }

  rememberFolderName(folder: Pick<Folder, "id" | "name">) {
    this.knownFolderNames.set(folder.id, folder.name.normalize("NFC"));
  }

  requireFolders(rule: readonly ResolvedFolderRule[] | undefined, ids: readonly string[], all = true) {
    if (rule?.some(entry => entry.missingRoles)) {
      throw new MailcpError("PERMISSION_DENIED", "The mail server did not declare every selected folder role. Edit this mailbox's folder permissions.");
    }
    if (!allowsFolders(rule, ids, all)) this.folderDenied();
  }

  async readMessage(account: AccountRecord, provider: MailProvider, ref: Ref<"message">, request: MailRead) {
    const restricted = this.folderRules(account, "read").length > 0;
    // Graph fetches attachments separately. Check the source on both sides of that request.
    const separate = restricted && request.attachments && account.provider === "outlook";
    const message = await provider.message(ref, separate ? { ...request, attachments: false } : request);
    if (restricted) await this.requireReadableMessage(account, provider, message);
    if (separate) {
      message.attachments = await provider.attachments(ref);
      await this.checkMessage(account, provider, ref, "read", { refreshNames: true });
    }
    return message;
  }

  async requireReadableMessage(account: AccountRecord, provider: FolderDirectory, message: Message) {
    const folders = this.folderIds(account, message, true);
    const rules = await this.messageReadRules(account, freshDirectory(provider), [folders], {
      refreshNames: true, refreshRoles: account.provider === "imap",
    });
    this.requireFolders(rules, folders, false);
  }

  async checkMessage(account: AccountRecord, provider: MailProvider, ref: Ref<"message">, permission: FolderPermission = "read",
    options?: FolderResolutionOptions) {
    const policies = this.folderRules(account, permission);
    if (!policies.length) return;
    const message = await provider.message(ref, { format: "metadata" });
    const candidates = this.folderIds(account, message, permission === "read" || policies.some(policy => policy.mode === "except"));
    const directory = options?.refreshRoles ? freshDirectory(provider) : provider;
    const rules = permission === "read" ? await this.messageReadRules(account, directory, [candidates], options)
      : await this.resolvedFolderRule(account, permission, directory, candidates, options);
    this.requireFolders(rules, candidates, permission !== "read");
    return message.folder_ids;
  }

  async readMessageData<T>(account: AccountRecord, provider: MailProvider, ref: Ref<"message">, read: () => Promise<T>) {
    const check = () => this.checkMessage(account, provider, ref, "read", { refreshNames: true, refreshRoles: account.provider === "imap" });
    await check();
    const data = await read();
    await check();
    return data;
  }

  folderDenied(): never {
    throw new MailcpError("PERMISSION_DENIED", "The client authorization does not allow this operation in the folder.");
  }

  parse<K extends RefKind>(id: string, kind: K, account?: string) {
    const value = this.refs.parse(id, kind);
    if (account !== undefined && value.account !== account) invalid("References must belong to the same account.");
    return value;
  }

  binding(tool: string, input: unknown, accounts: readonly AccountRecord[] = []) {
    const { userId, grantId, version, permissionRevision } = this.access;
    return { tool, input, userId, grantId, version, permissionRevision, accounts: accounts.map(row => [row.id, row.auth_version]) };
  }

  async beginWrite(account: AccountRecord, readUnits?: number) {
    if (account.provider === "outlook") {
      // A cross-mailbox move needs both quotas before it can create a destination copy.
      const pending = readUnits ? this.accounts.limitMailbox(account, { read: readUnits, write: 1 }) : undefined;
      if (pending && readUnits) this.outlookReads.set(account.id, { units: readUnits, pending });
      this.outlookWrite = { accountId: account.id, pending };
      await pending;
      return;
    }
    await this.accounts.limitMailbox(account, { read: readUnits, write: 1 });
    if (readUnits) this.readReservations.set(account.id, Promise.resolve());
  }

  private async reserveOutlookRequest(account: AccountRecord, kind: OutlookRequestKind) {
    const read = kind === "read" ? this.outlookReads.get(account.id) : undefined;
    const reservation = kind === "read" ? read : this.outlookWrite?.accountId === account.id ? this.outlookWrite : undefined;
    if (!reservation) return false;
    if (reservation.pending) {
      await reservation.pending;
      return false;
    }
    const storage = this.search?.accounts ?? this.accounts;
    const pending = storage.limitMailbox(account, kind === "read" ? { read: read!.units } : { write: 1 });
    reservation.pending = pending;
    try { await pending; } catch (error) {
      delete reservation.pending;
      throw error;
    }
    return true;
  }

  async beginRead(account: AccountRecord) {
    if (account.provider === "outlook") {
      if (!this.outlookReads.has(account.id)) this.outlookReads.set(account.id, { units: 1 });
      return;
    }
    const existing = this.readReservations.get(account.id);
    if (existing) return existing;
    const pending = (this.search?.accounts ?? this.accounts).limitMailbox(account, { read: 1 });
    this.readReservations.set(account.id, pending);
    try { await pending; } catch (error) {
      if (this.readReservations.get(account.id) === pending) this.readReservations.delete(account.id);
      throw error;
    }
  }

  async mail<T>(account: AccountRecord, call: (adapter: MailProvider) => Promise<T>, write = false, reserveRead = !write): Promise<T> {
    if (reserveRead) await this.beginRead(account);
    const current = await this.adapter(account);
    try {
      return await call(current.mail);
    } catch (error) {
      if (this.syncBudget && searchPageLimit(error)) throw new SyncWriteDeferred();
      const problem = searchPageLimit(error) ?? upstreamError(error, write);
      const failure = problem.code === "RATE_LIMITED" && !problem.provider
        ? new MailcpError(problem.code, problem.message, problem.retryAfter, account.provider) : problem;
      if (failure.code !== "REAUTH_REQUIRED" || !current.token) throw failure;
      if (this.synchronousCredentials || this.deferRefresh) throw new CredentialRefreshDeferred();
      const renewed = await this.adapter(account, current.token);
      if (account.provider === "outlook") this.graphStats.retries++;
      try { return await call(renewed.mail); }
      catch (retry) {
        const failure = searchPageLimit(retry) ?? upstreamError(retry, write);
        if (failure.code === "RATE_LIMITED" && !failure.provider) throw new MailcpError(failure.code, failure.message, failure.retryAfter, account.provider);
        throw failure;
      }
    }
  }

  private async adapter(account: AccountRecord, rejectedToken?: string) {
    const key = `${account.id}:${account.auth_version}`;
    // Concurrent items in one request share the credential lookup and refresh lease.
    const pending = this.opening.get(key);
    if (pending) return pending;
    const cached = this.adapters.get(key);
    if (cached && (rejectedToken === undefined || cached.token !== rejectedToken)) return cached;
    const opening = this.openAdapter(account, key, rejectedToken);
    this.opening.set(key, opening);
    try {
      const adapter = await opening;
      this.adapters.set(key, adapter);
      return adapter;
    } finally {
      this.opening.delete(key);
    }
  }

  private async openAdapter(account: AccountRecord, key: string, rejectedToken?: string): Promise<Adapter> {
    const initial = this.search?.prefetched.get(key);
    const credentials = this.search?.credentials ?? this.credentials;
    const credential = this.synchronousCredentials
      ? this.synchronousCredentials.get(key) : await credentials.get(account, rejectedToken, this.deferRefresh, initial);
    if (!credential) throw new MailcpError("PERMISSION_DENIED", "The account authorization changed.");
    const args: ProviderContext = { account, refs: this.refs, sendAllowlist: this.sendPolicy(account) };
    let built: Adapter;
    if (account.provider === "outlook" && credential.kind === "oauth") {
      const budget = this.syncBudget ?? this.search?.budget;
      const mailbox = new OutlookMailbox(budget?.db ?? this.env.DB, account.id, account.auth_version, budget);
      const graph = new Graph(credential.access_token, mailbox, this.graphStats,
        kind => this.reserveOutlookRequest(account, kind), budget?.spendExternal);
      built = { mail: new Outlook(args, graph, mailbox, this.remainingDraftRequests), token: credential.access_token };
    } else if (account.provider === "gmail" && credential.kind === "oauth") {
      // One adapter serves the mailbox throughout a preview segment. Reuse
      // drafts.list pages, but still fetch and verify each draft's own MIME.
      const draftIndex = this.syncDraftIndexes?.get(key) ?? (this.search && new GmailDraftIndex());
      built = { mail: new Gmail(args, credential.access_token, this.search?.budget.fetch, draftIndex,
        this.meterMail ? this.syncBudget : undefined), token: credential.access_token };
    } else if (account.provider === "imap" && credential.kind === "imap") {
      built = { mail: new Imap(args, credential, this.meterMail ? this.syncBudget?.spendExternal : this.search?.budget.spendExternal) };
    } else {
      return unsupported("This provider is unavailable.");
    }
    return built;
  }

}
