import type { AuthContext, Session } from "../auth/browser.ts";
import type { AccountRecord } from "../domain/account.ts";
import type { ProviderKind } from "../domain/model.ts";
import type { AccountPolicy, FolderRules, Scope } from "../domain/scopes.ts";
import type { ClientAccount, ClientAuthorization, ClientGrant } from "../storage/accounts.ts";
import { requestLocale, type Locale } from "./i18n.ts";
import type { ConfirmationPreview } from "./confirmation-view.ts";

export type AccountSummary = Pick<AccountRecord, "id" | "address" | "display_name" | "provider" | "status"> & {
  scopes: Scope[];
  aliasCount: number;
};
export type AccountDetails = Omit<AccountRecord, "user_id" | "external_key">;
export type ConsentAccount = Pick<AccountRecord, "id" | "address" | "provider"> & { available: readonly Scope[]; senders: string[] };
export type PermissionAccount = ConsentAccount & { auth_version: number; globalRules: FolderRules; accountPolicy?: AccountPolicy };
export type AccountSetup = { address: string; policy: AccountPolicy; message: string };
export type SetupScopes = Record<ProviderKind, Scope[]>;

export type PageContent =
  | { page: "setup"; missing: readonly string[] }
  | { page: "error"; message: string }
  | { page: "sign-in" }
  | { page: "home"; accounts: AccountSummary[]; clients: ClientAccount[] }
  | { page: "consent"; client: string; redirectHost: string; handle: string; accounts: ConsentAccount[]; requested: readonly Scope[] }
  | { page: "new-account"; provider: ProviderKind; available: Scope[]; providerScopes: SetupScopes; setup?: AccountSetup }
  | { page: "outlook-device"; id: string; code: string; url: string; pending: boolean }
  | { page: "account"; account: AccountDetails; policy: AccountPolicy; available: Scope[]; authorizedClients: number; saved: boolean; recoveryError?: string }
  | { page: "client"; grants: ClientAuthorization[] }
  | { page: "permissions"; grant: ClientGrant; accounts: PermissionAccount[]; globalAvailable: readonly Scope[]; saved: boolean; legacyConfirmSend: boolean }
  | { page: "confirmation-sign-in" }
  | { page: "confirmation"; preview: ConfirmationPreview; client?: string; reviewKey?: string }
  | { page: "confirmation-denied" }
  | { page: "confirmation-expired" }
  | { page: "confirmation-failed"; partial: boolean }
  | { page: "confirmation-result"; followUp?: boolean };

export type PageData = PageContent & { locale: Locale; owner?: Pick<Session, "csrf" | "identity_display_name"> };

export function pageData(c: AuthContext, content: PageContent, current?: Session): PageData {
  return {
    ...content, locale: requestLocale(c),
    owner: current && { csrf: current.csrf, identity_display_name: current.identity_display_name },
  };
}
