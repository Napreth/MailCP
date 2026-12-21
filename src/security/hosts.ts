import { resolve4, resolve6 } from "node:dns/promises";
import ipaddr from "ipaddr.js";
import type { Server } from "../domain/account.ts";
import { MailcpError, invalid } from "../domain/errors.ts";

export function mailHost(host: string) {
  const value = host.toLowerCase();
  if (value.length > 253 || ipaddr.isValid(value) ||
      !/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{1,62}$/.test(value) ||
      /\.(?:localhost|local|internal|invalid|test|example|onion)$/.test(value)) {
    throw new MailcpError("PERMISSION_DENIED", "Use a public mail server hostname.");
  }
  return value;
}

export function mailServer(server: Server): Server {
  const host = mailHost(server.host);
  if (server.security !== "tls" && server.security !== "starttls") invalid("Select a TLS encryption method.");
  if (!Number.isInteger(server.port) || server.port < 1 || server.port > 65535) invalid("Enter a port between 1 and 65535.");
  if (server.port === 25) invalid("Cloudflare Workers cannot connect to port 25.");
  if (!server.user || server.user.length > 254 || /[\u0000-\u001f\u007f]/.test(server.user)) invalid("Enter a valid username.");
  return { ...server, host };
}

export function publicAddress(value: string) {
  return ipaddr.isValid(value) && ipaddr.process(value).range() === "unicast";
}

export async function publicDestination(host: string) {
  const results = await Promise.allSettled([resolve4(host), resolve6(host)]);
  const addresses = results.flatMap(result => result.status === "fulfilled" ? result.value : []);
  if (!addresses.length) throw new MailcpError("UPSTREAM_UNAVAILABLE", "The mail server address could not be resolved.");
  if (addresses.some(value => !publicAddress(value))) {
    throw new MailcpError("PERMISSION_DENIED", "The mail server did not resolve exclusively to public addresses.");
  }
  return addresses[0];
}
