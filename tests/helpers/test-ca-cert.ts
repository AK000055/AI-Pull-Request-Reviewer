import { createPublicKey, generateKeyPairSync, sign } from 'node:crypto';

function encodeDerLength(len: number): Buffer {
  if (len < 0x80) {
    return Buffer.from([len]);
  }
  const bytes: number[] = [];
  let value = len;
  while (value > 0) {
    bytes.unshift(value & 0xff);
    value >>= 8;
  }
  return Buffer.from([0x80 | bytes.length, ...bytes]);
}

function derNode(tag: number, content: Buffer): Buffer {
  return Buffer.concat([Buffer.from([tag]), encodeDerLength(content.length), content]);
}

function derSeq(...items: Buffer[]): Buffer {
  return derNode(0x30, Buffer.concat(items));
}

function derSet(...items: Buffer[]): Buffer {
  return derNode(0x31, Buffer.concat(items));
}

function derOid(oidBytes: number[]): Buffer {
  return derNode(0x06, Buffer.from(oidBytes));
}

function derUtcTime(date: Date): Buffer {
  const yy = String(date.getUTCFullYear() % 100).padStart(2, '0');
  const mm = String(date.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(date.getUTCDate()).padStart(2, '0');
  const hh = String(date.getUTCHours()).padStart(2, '0');
  const mi = String(date.getUTCMinutes()).padStart(2, '0');
  const ss = String(date.getUTCSeconds()).padStart(2, '0');
  return derNode(0x17, Buffer.from(`${yy}${mm}${dd}${hh}${mi}${ss}Z`, 'ascii'));
}

// OID 1.2.840.10045.4.3.2 (ecdsa-with-SHA256)
const ECDSA_SHA256_ALG_ID = derSeq(derOid([0x2a, 0x86, 0x48, 0xce, 0x3d, 0x04, 0x03, 0x02]));
// OID 2.5.4.3 (commonName)
const CN_OID = derOid([0x55, 0x04, 0x03]);
// OID 2.5.29.19 (basicConstraints)
const BASIC_CONSTRAINTS_OID = derOid([0x55, 0x1d, 0x13]);
// OID 2.5.29.17 (subjectAltName)
const SAN_OID = derOid([0x55, 0x1d, 0x11]);

function toPem(label: string, der: Buffer): string {
  const b64 = der.toString('base64');
  const lines = b64.match(/.{1,64}/g) ?? [b64];
  return `-----BEGIN ${label}-----\n${lines.join('\n')}\n-----END ${label}-----\n`;
}

function buildX509CertificatePem(options: {
  subjectCn: string;
  issuerCn: string;
  subjectPublicKeyDer: Buffer;
  issuerPrivateKeyPem: string;
  isCa: boolean;
  serialByte: number;
  ipv4San?: [number, number, number, number];
}): string {
  const issuerName = derSeq(
    derSet(derSeq(CN_OID, derNode(0x0c, Buffer.from(options.issuerCn, 'utf8')))),
  );
  const subjectName = derSeq(
    derSet(derSeq(CN_OID, derNode(0x0c, Buffer.from(options.subjectCn, 'utf8')))),
  );

  const now = new Date();
  const notBefore = new Date(now.getTime() - 60_000);
  const notAfter = new Date(now.getTime() + 7 * 24 * 60 * 60 * 1000);

  const basicConstraintsValue = derSeq(derNode(0x01, Buffer.from([options.isCa ? 0xff : 0x00])));
  const extensions: Buffer[] = [
    derSeq(
      BASIC_CONSTRAINTS_OID,
      derNode(0x01, Buffer.from([0xff])),
      derNode(0x04, basicConstraintsValue),
    ),
  ];

  if (options.ipv4San !== undefined) {
    // GeneralName [7] iPAddress (IMPLICIT OCTET STRING, 4 bytes for IPv4)
    const sanValue = derSeq(derNode(0x87, Buffer.from(options.ipv4San)));
    extensions.push(derSeq(SAN_OID, derNode(0x04, sanValue)));
  }

  const tbsCert = derSeq(
    derNode(0xa0, derNode(0x02, Buffer.from([0x02]))), // version v3
    derNode(0x02, Buffer.from([options.serialByte])), // serialNumber
    ECDSA_SHA256_ALG_ID,
    issuerName,
    derSeq(derUtcTime(notBefore), derUtcTime(notAfter)),
    subjectName,
    options.subjectPublicKeyDer,
    derNode(0xa3, derSeq(...extensions)),
  );

  const signature = sign('sha256', tbsCert, options.issuerPrivateKeyPem);
  const certDer = derSeq(
    tbsCert,
    ECDSA_SHA256_ALG_ID,
    derNode(0x03, Buffer.concat([Buffer.from([0x00]), signature])),
  );

  return toPem('CERTIFICATE', certDer);
}

/**
 * Generates an ephemeral self-signed X.509 v3 PEM certificate strictly in memory using node:crypto
 * (zero child_process, zero committed keys/certs) for Redis CA validation unit tests.
 */
export function generateTestCertificatePem(options: {
  isCa: boolean;
  commonName?: string;
}): string {
  const { privateKey, publicKey } = generateKeyPairSync('ec', {
    namedCurve: 'prime256v1',
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    publicKeyEncoding: { type: 'spki', format: 'pem' },
  });
  const cn = options.commonName ?? (options.isCa ? 'M8 Redis Test Root CA' : 'M8 Leaf Cert');
  return buildX509CertificatePem({
    subjectCn: cn,
    issuerCn: cn,
    subjectPublicKeyDer: createPublicKey(publicKey).export({ type: 'spki', format: 'der' }),
    issuerPrivateKeyPem: privateKey,
    isCa: options.isCa,
    serialByte: 1,
  });
}

/**
 * Generates an ephemeral test root CA and a loopback (`127.0.0.1`) leaf server certificate signed
 * by that CA strictly in memory for testing Node.js TLS `ca` replacement semantics.
 */
export function generateTestCaAndLoopbackServerCert(caCommonName: string): {
  caPem: string;
  serverCertPem: string;
  serverKeyPem: string;
} {
  const caKeys = generateKeyPairSync('ec', {
    namedCurve: 'prime256v1',
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    publicKeyEncoding: { type: 'spki', format: 'pem' },
  });
  const serverKeys = generateKeyPairSync('ec', {
    namedCurve: 'prime256v1',
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    publicKeyEncoding: { type: 'spki', format: 'pem' },
  });

  const caPem = buildX509CertificatePem({
    subjectCn: caCommonName,
    issuerCn: caCommonName,
    subjectPublicKeyDer: createPublicKey(caKeys.publicKey).export({ type: 'spki', format: 'der' }),
    issuerPrivateKeyPem: caKeys.privateKey,
    isCa: true,
    serialByte: 1,
  });

  const serverCertPem = buildX509CertificatePem({
    subjectCn: '127.0.0.1',
    issuerCn: caCommonName,
    subjectPublicKeyDer: createPublicKey(serverKeys.publicKey).export({
      type: 'spki',
      format: 'der',
    }),
    issuerPrivateKeyPem: caKeys.privateKey,
    isCa: false,
    serialByte: 2,
    ipv4San: [127, 0, 0, 1],
  });

  return {
    caPem,
    serverCertPem,
    serverKeyPem: serverKeys.privateKey,
  };
}
