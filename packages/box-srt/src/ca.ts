/**
 * `srt` の箱ごとの使い捨ての CA（D-54）。資格プロキシが箱の HTTPS を開くために、ホスト名ごとの証明書を作る。
 *
 * - 鍵は Node.js の crypto で作り（RSA 2048）、証明書は node-forge で組み立てて署名する
 * - CA の秘密鍵はメモリにだけ置き、ファイルに書かない。箱から読めるのは CA の証明書だけ
 * - 有効期限は1日（時計のずれのため、始まりを1時間前にする）。CA は下に CA を作れない（pathLen 0）
 */
import { generateKeyPairSync, randomBytes } from "node:crypto";
import { isIP } from "node:net";
import forge from "node-forge";

export interface LeafCertificate {
  /** PEM の秘密鍵 */
  readonly key: string;
  /** PEM の証明書 */
  readonly cert: string;
}

export interface BoxCa {
  /** 箱に渡す CA の証明書（PEM） */
  readonly certPem: string;
  /** ホスト名（小文字）か IP アドレスの証明書。同じホストには同じものを返す */
  leafFor(host: string): LeafCertificate;
}

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
/** 覚えておく証明書の数（超えたら古いものから忘れる） */
const MAX_LEAVES = 256;

function newRsaKey(): forge.pki.rsa.PrivateKey {
  const { privateKey } = generateKeyPairSync("rsa", {
    modulusLength: 2048,
    privateKeyEncoding: { type: "pkcs1", format: "pem" },
    publicKeyEncoding: { type: "spki", format: "pem" },
  });
  return forge.pki.privateKeyFromPem(privateKey);
}

function publicOf(key: forge.pki.rsa.PrivateKey): forge.pki.rsa.PublicKey {
  return forge.pki.setRsaPublicKey(key.n, key.e);
}

/**
 * ランダムな16バイトの通し番号（16進）。先頭のバイトを 0x40〜0x7f にして、正の値で、DER の整数として
 * 最短の形にする。先頭が 0x00 のままだと、node-forge は 0x00 を1つしか外さないので、先頭の2バイトが 0x00 の
 * ときに余分な 0 の詰め物が残り、OpenSSL が証明書を読めない（ERR_OSSL_ASN1_ILLEGAL_PADDING）
 */
export function serialFromBytes(random: Uint8Array): string {
  const bytes = Buffer.from(random);
  bytes[0] = ((bytes[0] ?? 0) & 0x3f) | 0x40;
  return bytes.toString("hex");
}

function serial(): string {
  return serialFromBytes(randomBytes(16));
}

export function createBoxCa(now: Date = new Date()): BoxCa {
  const notBefore = new Date(now.getTime() - HOUR_MS);
  const notAfter = new Date(now.getTime() + DAY_MS);

  const caKey = newRsaKey();
  const ca = forge.pki.createCertificate();
  ca.publicKey = publicOf(caKey);
  ca.serialNumber = serial();
  ca.validity.notBefore = notBefore;
  ca.validity.notAfter = notAfter;
  const caName = [
    { name: "commonName", value: `AIcoop srt box CA ${randomBytes(4).toString("hex")}` },
    { name: "organizationName", value: "AIcoop" },
  ];
  ca.setSubject(caName);
  ca.setIssuer(caName);
  ca.setExtensions([
    { name: "basicConstraints", cA: true, pathLenConstraint: 0, critical: true },
    { name: "keyUsage", keyCertSign: true, cRLSign: true, critical: true },
    { name: "subjectKeyIdentifier" },
  ]);
  ca.sign(caKey, forge.md.sha256.create());
  const caKeyId = ca.generateSubjectKeyIdentifier().getBytes();
  const certPem = forge.pki.certificateToPem(ca);

  // 箱の中のどのホストの証明書にも、同じ鍵を使う（作るのに時間がかかるため）
  const leafKey = newRsaKey();
  const leafKeyPem = forge.pki.privateKeyToPem(leafKey);
  const leaves = new Map<string, LeafCertificate>();

  return {
    certPem,
    leafFor(host: string): LeafCertificate {
      const cached = leaves.get(host);
      if (cached !== undefined) return cached;
      const ip = isIP(host) !== 0;
      if (!ip && !/^[a-z0-9.-]{1,253}$/.test(host)) {
        throw new TypeError("証明書を作れないホスト名です");
      }
      const cert = forge.pki.createCertificate();
      cert.publicKey = publicOf(leafKey);
      cert.serialNumber = serial();
      cert.validity.notBefore = notBefore;
      cert.validity.notAfter = notAfter;
      cert.setSubject([{ name: "commonName", value: host.slice(0, 64) }]);
      cert.setIssuer(caName);
      cert.setExtensions([
        { name: "basicConstraints", cA: false, critical: true },
        { name: "keyUsage", digitalSignature: true, keyEncipherment: true, critical: true },
        { name: "extKeyUsage", serverAuth: true },
        {
          name: "subjectAltName",
          altNames: [ip ? { type: 7, ip: host } : { type: 2, value: host }],
        },
        { name: "authorityKeyIdentifier", keyIdentifier: caKeyId },
      ]);
      cert.sign(caKey, forge.md.sha256.create());
      const leaf = { key: leafKeyPem, cert: forge.pki.certificateToPem(cert) };
      if (leaves.size >= MAX_LEAVES) {
        const oldest = leaves.keys().next().value;
        if (oldest !== undefined) leaves.delete(oldest);
      }
      leaves.set(host, leaf);
      return leaf;
    },
  };
}
