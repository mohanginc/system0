import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import crc32c from 'crc-32/crc32c.js';

const format = 'system0/sqlite3mc/sqlcipher4/v1';
const crc = bytes => crc32c.buf(bytes) >>> 0;
const checksum = bytes => ({ value: crc(bytes) });

export function kmsName(env = process.env) {
  const mode = env.SYSTEM0_DB_ENCRYPTION;
  const name = env.SYSTEM0_KMS_KEY;
  if (!mode && !name) return null;
  if (mode !== 'kms' || !/^projects\/[\w.-]+\/locations\/[\w-]+\/keyRings\/[\w-]+\/cryptoKeys\/[\w-]+$/.test(name || '')) {
    throw new Error('DB 암호화 설정을 확인하세요. kms 모드와 Cloud KMS 키 경로가 필요합니다.');
  }
  return name;
}

async function useKms(name, method, bytes, client) {
  const aad = Buffer.from(format + ':' + name);
  const input = method === 'encrypt' ? 'plaintext' : 'ciphertext';
  const output = method === 'encrypt' ? 'ciphertext' : 'plaintext';
  if (!client && (process.env.GOOGLE_SDK_NODE_LOGGING || process.env.GRPC_TRACE)) {
    throw new Error('DB 키 처리 전 Google SDK와 gRPC 디버그 로그를 꺼 주세요.');
  }
  const kms = client ?? new (await import('@google-cloud/kms')).KeyManagementServiceClient();
  try {
    const [result] = await kms[method]({
      name, [input]: bytes, [input + 'Crc32c']: checksum(bytes),
      additionalAuthenticatedData: aad, additionalAuthenticatedDataCrc32c: checksum(aad),
    }, { timeout: 15000 });
    const value = result[output];
    if (!Buffer.isBuffer(value) || !value.length || crc(value) !== Number(result[output + 'Crc32c']?.value)
      || (method === 'encrypt' && (!result.verifiedPlaintextCrc32c || !result.verifiedAdditionalAuthenticatedDataCrc32c))
      || (method === 'decrypt' && value.length !== 32)) {
      if (method === 'decrypt' && Buffer.isBuffer(value)) value.fill(0);
      throw new Error('KMS 응답 무결성 확인에 실패했습니다.');
    }
    return value;
  } catch (error) {
    const code = Number.isInteger(error.code) ? ' (' + error.code + ')' : '';
    throw new Error('Cloud KMS DB 키 처리 실패' + code + '. 키 경로·인증·권한과 키 파일을 확인하세요.');
  } finally {
    if (!client) await kms.close();
  }
}

// KMS로 보내는 평문은 매 DB마다 생성한 32바이트 데이터 키뿐이다.
export async function wrapNewKey(name, client) {
  if (!name) throw new Error('테스트 DB용 KMS 키가 필요합니다.');
  const key = randomBytes(32);
  try {
    const ciphertext = await useKms(name, 'encrypt', key, client);
    return JSON.stringify({ format, name, wrappedKey: ciphertext.toString('base64') }) + '\n';
  } finally { key.fill(0); }
}

export async function unwrapKey(metadata, name, client) {
  const { format: version, name: savedName, wrappedKey } = JSON.parse(metadata);
  if (!name || savedName !== name || version !== format || !wrappedKey
    || typeof wrappedKey !== 'string' || Buffer.from(wrappedKey, 'base64').toString('base64') !== wrappedKey) {
    throw new Error('DB와 일치하는 KMS 키 파일이 필요합니다.');
  }
  return useKms(name, 'decrypt', Buffer.from(wrappedKey, 'base64'), client);
}

export const keyFile = filename => filename + '-kms.json';

export async function readDatabaseKey(filename, name = kmsName(), client) {
  if (!name) return null;
  if (!filename || filename === ':memory:') throw new Error('암호화된 DB 파일 경로가 필요합니다.');
  return unwrapKey(readFileSync(keyFile(filename), 'utf8'), name, client);
}
