import type { AccountRecord } from "../domain/account.ts";
import { MailcpError, invalid, unsupported, upstreamError } from "../domain/errors.ts";
import type { Folder, Message } from "../domain/model.ts";
import type { MailProvider, ProviderContext } from "../domain/provider.ts";
import { References, type Ref, type RefKind } from "../domain/references.ts";
import { intersectRecipientPolicies } from "../domain/recipient-policy.ts";
import { allowsFolders, type Access, type ClientPermission, type FolderPermission, type FolderRule, type GrantIdentity, type ResolvedFolderRule, type Scope } from "../domain/scopes.ts";
import type { ResourceEnv } from "../env.ts";
import { activeGrant } from "../auth/server.ts";
import { Credentials } from "../credentials/credentials.ts";
import { capability } from "../providers/capabilities.ts";
import { Gmail } from "../providers/gmail.ts";
import { Graph } from "../providers/graph.ts";
import { Imap } from "../providers/imap.ts";
import { Outlook } from "../providers/outlook.ts";
import { Accounts } from "../storage/accounts.ts";

export class Context {
  readonly env: ResourceEnv;
  readonly access: Access;
  readonly trace: string;
  readonly accounts: Accounts;
  readonly refs: References;
  private readonly credentials: Credentials;
  private readonly readAccounts = new Map<string, Promise<AccountRecord>>();
  private readonly adapters = new Map<string, { mail: MailProvider; token?: string }>();
  private readonly readLimited = new Set<string>();
  private readonly resolvedRules = new Map<string, ResolvedFolderRule>();
  private readonly knownFolderNames = new Map<string, string | null>();

  constructor(env: ResourceEnv, access: Access, trace: string = crypto.randomUUID(), readonly workflow = false,
    submittedCursor?: { value: string; at: number }) {
    this.env = env;
    this.access = access;
    this.trace = trace;
    this.accounts = new Accounts(env);
    this.refs = new References(env.SIGNING_KEY, submittedCursor);
    this.credentials = new Credentials(env, this.accounts);
  }

  static async job(env: ResourceEnv, identity: GrantIdentity, tokenScopes: readonly string[]) {
    const accounts = new Accounts(env);
    const access = await accounts.access(identity, undefined, tokenScopes);
    const grant = await accounts.grant(identity.userId, identity.grantId);
    if (!grant?.oauth_grant_ref || !await activeGrant(env, identity.userId, grant.oauth_grant_ref)) {
      throw new MailcpError("PERMISSION_DENIED", "The client authorization expired or was revoked.");
    }
    return new Context(env, access, crypto.randomUUID(), true);
  }

  async refresh() {
    const { userId, grantId, version, tokenScopes } = this.access;
    const access = await this.accounts.access({ userId, grantId, version }, undefined, tokenScopes);
    return new Context(this.env, access, this.trace, this.workflow);
  }

  async require(id: string, scopes: readonly Scope[], active = true) {
    const account = await this.accounts.require(this.access, id, scopes, active);
    if (active && scopes.some(scope => !["native", "mapped"].includes(capability(account, scope)))) {
      unsupported("The connected upstream scopes or provider do not support this operation.");
    }
    return account;
  }

  readAccount(id: string) {
    let account = this.readAccounts.get(id);
    if (!account) {
      account = this.require(id, ["mail.read"]);
      this.readAccounts.set(id, account);
    }
    return account;
  }

  async canReadMessage(id: string) {
    try {
      const ref = this.refs.parse(id, "message");
      const account = await this.readAccount(ref.account);
      if (this.folderRules(account, "read").length) await this.mail(account, provider => this.checkMessage(account, provider, ref));
      return true;
    } catch {
      return false;
    }
  }

  async allowed(ids: string[] | undefined, scope: Scope, active = true) {
    const requested = ids ?? [...this.access.scopes].filter(([, allowed]) => allowed.has(scope)).map(([id]) => id);
    if (requested.length > 100) invalid("Select fewer accounts.");
    return Promise.all([...new Set(requested)].sort().map(id => this.require(id, [scope], active)));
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

  async resolvedFolderRule(account: AccountRecord, permission: FolderPermission, provider: MailProvider, candidates: readonly string[]) {
    const rules = this.folderRules(account, permission);
    if (!rules.length) return undefined;
    const resolved: ResolvedFolderRule[] = [];
    for (const [index, rule] of rules.entries()) {
      resolved.push(await this.resolveFolderRule(`${account.id}:${account.auth_version}:${permission}:${index}`, account, rule, provider, candidates));
    }
    return resolved;
  }

  private async resolveFolderRule(key: string, account: AccountRecord, rule: FolderRule,
    provider: MailProvider, candidates: readonly string[]) {
    let resolved = this.resolvedRules.get(key);
    if (!resolved) {
      const roleIds = rule.roles?.length ? await provider.folderIdsForRoles(rule.roles) : [];
      resolved = { mode: rule.mode, ids: new Set([...rule.folders.map(folder => folder.id), ...roleIds]) };
      this.resolvedRules.set(key, resolved);
    }
    if (!rule.names?.length || !candidates.length) return resolved;
    const additional = [...new Set(candidates)].filter(id => !resolved.ids.has(id));
    const missing = additional.filter(id => !this.knownFolderNames.has(id));
    if (missing.length) {
      const fetched = await provider.folderNames(missing.map(id => this.parse(id, "folder", account.id)));
      for (const id of missing) this.knownFolderNames.set(id, fetched.get(id)?.normalize("NFC") ?? null);
    }
    const requested = new Set(rule.names);
    const ids = new Set(resolved.ids);
    const unresolved = new Set<string>();
    for (const id of additional) {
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
    if (!allowsFolders(rule, ids, all)) this.folderDenied();
  }

  async checkMessage(account: AccountRecord, provider: MailProvider, ref: Ref<"message">, permission: FolderPermission = "read") {
    const policies = this.folderRules(account, permission);
    if (!policies.length) return;
    const message = await provider.message(ref, { format: "metadata" });
    const candidates = this.folderIds(account, message, permission === "read" || policies.some(policy => policy.mode === "except"));
    this.requireFolders(await this.resolvedFolderRule(account, permission, provider, candidates), candidates, permission !== "read");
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

  async mail<T>(account: AccountRecord, call: (adapter: MailProvider) => Promise<T>, write = false): Promise<T> {
    if (!write && !this.readLimited.has(account.id)) {
      await this.accounts.limit(`read:${this.access.userId}:${account.id}`, 120);
      this.readLimited.add(account.id);
    }
    const current = await this.adapter(account);
    try {
      return await call(current.mail);
    } catch (error) {
      const problem = upstreamError(error, write);
      const failure = problem.code === "RATE_LIMITED" && !problem.provider
        ? new MailcpError(problem.code, problem.message, problem.retryAfter, account.provider) : problem;
      if (failure.code !== "REAUTH_REQUIRED" || !current.token) throw failure;
      const renewed = await this.adapter(account, current.token);
      try { return await call(renewed.mail); }
      catch (retry) {
        const failure = upstreamError(retry, write);
        if (failure.code === "RATE_LIMITED") throw new MailcpError(failure.code, failure.message, failure.retryAfter, account.provider);
        throw failure;
      }
    }
  }

  private async adapter(account: AccountRecord, rejectedToken?: string) {
    const key = `${account.id}:${account.auth_version}`;
    const cached = this.adapters.get(key);
    if (cached && rejectedToken === undefined) return cached;
    const credential = await this.credentials.get(account, rejectedToken);
    const args: ProviderContext = { account, refs: this.refs, sendAllowlist: this.sendPolicy(account) };
    let built: { mail: MailProvider; token?: string };
    if (account.provider === "outlook" && credential.kind === "oauth") {
      built = { mail: new Outlook(args, new Graph(credential.access_token)), token: credential.access_token };
    } else if (account.provider === "gmail" && credential.kind === "oauth") {
      built = { mail: new Gmail(args, credential.access_token), token: credential.access_token };
    } else if (account.provider === "imap" && credential.kind === "imap") {
      built = { mail: new Imap(args, credential) };
    } else {
      return unsupported("This provider is unavailable.");
    }
    this.adapters.set(key, built);
    return built;
  }

}
