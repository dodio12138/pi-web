// Names of files that are not a project's own content: what version control, the
// system and Studio keep beside it, and what usually holds secrets. With them the
// one secret that is known by its content, whatever its file is called.

const VERSION_CONTROL = new Set([".git", ".hg", ".svn"]);
const SYSTEM_FILES = new Set([".ds_store", "thumbs.db", "desktop.ini"]);

/** Left out of the package and reported. Nothing below such a directory is looked at. */
export function exclusionRule(name: string): string | null {
  const lower = name.toLowerCase();
  if (VERSION_CONTROL.has(lower)) return "exclude.versionControl";
  if (SYSTEM_FILES.has(lower) || lower.startsWith("._")) return "exclude.systemFile";
  if (lower === ".studio") return "exclude.studioState";
  return null;
}

const SECRET_NAMES = new Set([
  ".netrc", "_netrc", ".npmrc", ".pypirc", ".git-credentials", ".htpasswd", ".pgpass", "credentials.json", "auth.json",
  ".ssh", ".aws", ".gnupg", ".kube",
]);
const SECRET_PATTERNS = [
  /^id_(?:rsa|dsa|ecdsa|ed25519)(?:_sk)?$/,
  /\.(?:p12|pfx|jks|keystore|ppk|kdbx|mobileprovision)$/,
  /^\.env(?:rc|\..+)?$/,
  /^(?:client_secret|service[-_]account).*\.json$/,
];
const ENV_TEMPLATE = /^\.env\.(?:example|sample|template)$/;

/** Refused rather than left out: the author has to notice it, and the package may not work without it. */
export function isSecretName(name: string): boolean {
  const lower = name.toLowerCase();
  return SECRET_NAMES.has(lower) || (SECRET_PATTERNS.some((pattern) => pattern.test(lower)) && !ENV_TEMPLATE.test(lower));
}

/** Why publishing would never put a file with this name into a tree, or null. */
export const refusedNameRule = (name: string): string | null => exclusionRule(name) ?? (isSecretName(name) ? "secret.fileName" : null);

const PRIVATE_KEY = /-----BEGIN (?:[A-Z0-9]+ ){0,3}PRIVATE KEY(?: BLOCK)?-----/;
/** Whether the header of a private key stands in these bytes. */
export const holdsPrivateKey = (bytes: Buffer): boolean => bytes.includes("PRIVATE KEY") && PRIVATE_KEY.test(bytes.toString("latin1"));
