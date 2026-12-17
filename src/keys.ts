// the pool's keys, generated once
import ssh2 from "ssh2";

export interface Keys {
  readonly host: string; // ssh host key
  readonly client: string; // logs in to sandboxes
  readonly cacheToken: string;
  readonly cacheKey: string; // nix signing key
}

export function parseKey(text: string) {
  const key = ssh2.utils.parseKey(text);
  if (key instanceof Error) throw key;
  return Array.isArray(key) ? key[0] : key;
}

export function publicKey(text: string) {
  const key = parseKey(text);
  return `${key.type} ${key.getPublicSSH().toString("base64")}`;
}

async function ed25519() {
  const pair = await crypto.subtle.generateKey("Ed25519", true, ["sign"]);
  if (!("privateKey" in pair)) throw new Error("Ed25519: no key pair");
  const jwk = await crypto.subtle.exportKey("jwk", pair.privateKey);
  if (jwk instanceof ArrayBuffer || !jwk.d || !jwk.x) throw new Error("Ed25519: no jwk");
  return { seed: Buffer.from(jwk.d, "base64url"), pub: Buffer.from(jwk.x, "base64url") };
}

// openssh's private key format; ssh2's own generator drops a public key's leading zero bytes
export async function sshKey() {
  const { seed, pub } = await ed25519();
  const str = (b: Uint8Array) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(b.length);
    return Buffer.concat([len, b]);
  };
  const type = Buffer.from("ssh-ed25519");
  const priv = Buffer.concat([
    Buffer.alloc(8),
    str(type),
    str(pub),
    str(Buffer.concat([seed, pub])),
    str(Buffer.alloc(0)),
  ]);
  const pad = Buffer.from([1, 2, 3, 4, 5, 6, 7].slice(0, -priv.length & 7));
  const body = Buffer.concat([
    Buffer.from("openssh-key-v1\0"),
    str(Buffer.from("none")),
    str(Buffer.from("none")),
    str(Buffer.alloc(0)),
    Buffer.from([0, 0, 0, 1]),
    str(Buffer.concat([str(type), str(pub)])),
    str(Buffer.concat([priv, pad])),
  ]);
  const lines = body.toString("base64").match(/.{1,70}/g) ?? [];
  return ["-----BEGIN OPENSSH PRIVATE KEY-----", ...lines, "-----END OPENSSH PRIVATE KEY-----"].join("\n");
}

export async function generateKeys(): Promise<Keys> {
  const { seed, pub } = await ed25519();
  return {
    host: await sshKey(),
    client: await sshKey(),
    cacheToken: Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("hex"),
    cacheKey: `boat-nix-builder:${Buffer.concat([seed, pub]).toString("base64")}`,
  };
}
