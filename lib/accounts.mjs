import { argon2, createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
import { writeFileSync, rmSync } from 'node:fs';
import { transaction } from './database.mjs';

const derive = promisify(argon2);
const encode = value => value.toString('base64').replace(/=+$/, '');
const profile = `id, username, name, role, active,
  (SELECT min(discord_id) FROM staff_discord_links WHERE account_id=staff_accounts.id HAVING count(*)=1) AS discordId`;
const digest = value => createHash('sha256').update(value).digest();
const randomToken = () => randomBytes(32).toString('base64url');
const sessionMs = 12 * 60 * 60 * 1000;
const setupMs = 60 * 60 * 1000;
const usernamePattern = /^[a-zA-Z0-9][a-zA-Z0-9._-]{2,39}$/;
const string = value => typeof value === 'string' ? value : '';
const usernameOf = body => string(body.username).trim().toLowerCase();
export class AccountError extends Error {
  constructor(message, status = 400) { super(message); this.status = status; }
}

async function passwordHash(password, salt = randomBytes(16)) {
  const key = await derive('argon2id', { message: password, nonce: salt, parallelism: 1,
    memory: 19456, passes: 2, tagLength: 32 });
  return '$argon2id$v=19$m=19456,t=2,p=1$' + encode(salt) + '$' + encode(key);
}

async function matches(password, stored) {
  const salt = stored ? Buffer.from(stored.split('$')[4], 'base64') : randomBytes(16);
  const candidate = await passwordHash(string(password), salt);
  return Boolean(stored && candidate.length === stored.length &&
    timingSafeEqual(Buffer.from(candidate), Buffer.from(stored)));
}

function checkPassword(password) {
  const length = [...string(password)].length;
  if (length < 12 || length > 128 || !password.trim()) throw new AccountError('비밀번호는 12~128자로 입력해 주세요.');
}

function discordId(value) {
  if (value === '' || value == null) return null;
  if (typeof value !== 'string' || !/^\d{17,20}$/.test(value)) throw new AccountError('디스코드 사용자 ID를 확인해 주세요.');
  return value;
}

function user(row) {
  return row && { id: row.id, username: row.username, name: row.name, role: row.role, active: Boolean(row.active), discordId: row.discordId };
}

export function createAccounts(db, { databasePath, adminSetupToken }) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS staff_accounts (
      id INTEGER PRIMARY KEY, username TEXT NOT NULL UNIQUE COLLATE NOCASE, name TEXT NOT NULL,
      password_hash TEXT NOT NULL, role TEXT NOT NULL CHECK(role IN ('admin','staff')),
      active INTEGER NOT NULL DEFAULT 1 CHECK(active IN (0,1)), discord_id TEXT UNIQUE
    );
    CREATE TABLE IF NOT EXISTS staff_discord_links (
      discord_id TEXT NOT NULL PRIMARY KEY, account_id INTEGER NOT NULL REFERENCES staff_accounts(id),
      label TEXT NOT NULL DEFAULT ''
    );
    CREATE INDEX IF NOT EXISTS staff_discord_account ON staff_discord_links(account_id);
    CREATE TABLE IF NOT EXISTS staff_sessions (
      token_hash BLOB PRIMARY KEY, account_id INTEGER NOT NULL REFERENCES staff_accounts(id),
      expires_at INTEGER NOT NULL
    ) WITHOUT ROWID;
    CREATE INDEX IF NOT EXISTS staff_session_account ON staff_sessions(account_id);
  `);
  // 이전 단일 연결을 한 번만 옮긴다. 해제한 ID가 재시작 때 복원되지 않도록 같은 트랜잭션에서 비운다.
  if (db.prepare('SELECT 1 FROM staff_accounts WHERE discord_id IS NOT NULL LIMIT 1').get()) {
    transaction(db, () => db.exec(`
      INSERT INTO staff_discord_links(discord_id,account_id) SELECT discord_id,id FROM staff_accounts WHERE discord_id IS NOT NULL;
      UPDATE staff_accounts SET discord_id=NULL WHERE discord_id IS NOT NULL;
    `));
  }
  const anyAccount = () => Boolean(db.prepare('SELECT 1 FROM staff_accounts LIMIT 1').get());
  const links = db.prepare('SELECT discord_id AS discordId, label FROM staff_discord_links WHERE account_id=? ORDER BY rowid');
  const withLinks = row => row && { ...user(row), discordLinks: links.all(row.id) };
  const get = id => withLinks(db.prepare('SELECT ' + profile + ' FROM staff_accounts WHERE id=?').get(id));
  const setupFile = databasePath !== ':memory:' && !adminSetupToken ? databasePath + '.setup-code.txt' : null;
  const deadline = Date.now() + setupMs;
  let setupDigest, expiry;
  if (!anyAccount()) {
    const token = adminSetupToken || randomToken();
    if (setupFile) {
      rmSync(setupFile, { force: true });
      writeFileSync(setupFile, token + '\n', { flag: 'wx', mode: 0o600 });
    }
    setupDigest = digest(token);
  }
  function finishSetup() {
    clearTimeout(expiry);
    setupDigest = null;
    if (setupFile) {
      try { rmSync(setupFile, { force: true }); }
      catch { console.error('만료된 최초 설정 코드 파일을 정리할 수 없습니다.'); }
    }
  }
  if (setupDigest) expiry = setTimeout(finishSetup, setupMs).unref();
  const setupAvailable = () => Boolean(setupDigest && Date.now() < deadline && !anyAccount());
  function checkSetup(token) {
    if (!setupAvailable()) throw new AccountError('최초 관리자 설정이 종료되었습니다.', 403);
    if (!timingSafeEqual(setupDigest, digest(string(token)))) throw new AccountError('일회용 설정 코드를 확인해 주세요.', 403);
  }
  function createSession(account, oldToken) {
    const token = randomToken();
    db.prepare('DELETE FROM staff_sessions WHERE expires_at <= ? OR token_hash = ?').run(Date.now(), digest(oldToken));
    db.prepare('INSERT INTO staff_sessions VALUES (?, ?, ?)').run(digest(token), account.id, Date.now() + sessionMs);
    return { user: user(account), token, maxAge: sessionMs };
  }
  function addDiscord(id, value, label = '') {
    if (!discordId(value)) throw new AccountError('디스코드 사용자 ID를 입력해 주세요.');
    if (typeof label !== 'string' || [...label.trim()].length > 50 || /[\x00-\x1f]/.test(label)) {
      throw new AccountError('디스코드 표시명은 한 줄로 50자 이내로 입력해 주세요.');
    }
    const inserted = db.prepare(`INSERT INTO staff_discord_links(discord_id,account_id,label)
      VALUES (?,?,?) ON CONFLICT(discord_id) DO NOTHING`).run(value, id, label.trim());
    if (!inserted.changes) throw new AccountError('이미 연결된 디스코드 ID입니다.', 409);
  }
  async function create(body, role, oldToken) {
    const first = role === 'admin';
    if (first) checkSetup(body.token);
    const username = usernameOf(body), name = string(body.name).trim();
    if (!usernamePattern.test(username)) throw new AccountError('아이디는 영문·숫자로 시작하는 영문, 숫자, 점, 밑줄, 하이픈 3~40자로 입력하세요.');
    if (!name || [...name].length > 50 || /[\x00-\x1f]/.test(name)) throw new AccountError('이름은 1~50자로 입력해 주세요.');
    const discord = first ? null : discordId(body.discordId);
    checkPassword(body.password);
    const hash = await passwordHash(body.password);
    const result = transaction(db, () => {
      // 두 창에서 동시에 비밀번호 계산을 끝내도 최초 관리자는 한 명만 생성한다.
      if (first) checkSetup(body.token);
      if (db.prepare('SELECT 1 FROM staff_accounts WHERE username=?').get(username)) throw new AccountError('이미 사용 중인 아이디입니다.', 409);
      const { lastInsertRowid } = db.prepare('INSERT INTO staff_accounts (username,name,password_hash,role) VALUES (?,?,?,?)')
        .run(username, name, hash, role);
      if (discord) addDiscord(lastInsertRowid, discord);
      const account = get(lastInsertRowid);
      return first ? createSession(account, oldToken) : account;
    });
    if (first) finishSetup();
    return result;
  }
  const session = token => token && user(db.prepare('SELECT ' + profile + ' FROM staff_accounts WHERE active=1 AND id=(' +
    'SELECT account_id FROM staff_sessions WHERE token_hash=? AND expires_at>?)').get(digest(token), Date.now()));
  return {
    setupAvailable, session,
    setup: (body, oldToken) => create(body, 'admin', oldToken),
    add: body => create(body, 'staff'),
    list: () => db.prepare('SELECT ' + profile + ' FROM staff_accounts ORDER BY id').all().map(withLinks),
    byDiscord: id => user(db.prepare(`SELECT ${profile} FROM staff_accounts
      WHERE id=(SELECT account_id FROM staff_discord_links WHERE discord_id=?)`).get(id)),
    async login(body, oldToken) {
      const account = db.prepare('SELECT id,password_hash FROM staff_accounts WHERE username=? AND active=1').get(usernameOf(body));
      if (!(await matches(body.password, account?.password_hash)) ||
          !db.prepare('SELECT 1 FROM staff_accounts WHERE active=1 AND id=? AND password_hash=?').get(account.id, account.password_hash)) {
        throw new AccountError('아이디 또는 비밀번호를 확인해 주세요.', 401);
      }
      return createSession(get(account.id), oldToken);
    },
    logout: token => db.prepare('DELETE FROM staff_sessions WHERE token_hash=?').run(digest(token)),
    async changePassword(token, body) {
      const account = session(token);
      checkPassword(body.password);
      const prev = db.prepare('SELECT password_hash FROM staff_accounts WHERE id=?').get(account.id);
      if (!await matches(body.currentPassword, prev.password_hash)) throw new AccountError('현재 비밀번호를 확인해 주세요.');
      if (body.currentPassword === body.password) throw new AccountError('새 비밀번호는 기존 비밀번호와 다르게 입력해 주세요.');
      const hash = await passwordHash(body.password);
      return transaction(db, () => {
        if (!session(token)) throw new AccountError('다시 로그인해 주세요.', 401);
        db.prepare('UPDATE staff_accounts SET password_hash=? WHERE id=?').run(hash, account.id);
        db.prepare('DELETE FROM staff_sessions WHERE account_id=?').run(account.id);
        return createSession(account, token);
      });
    },
    update(id, body) {
      const account = get(id);
      if (!account) throw new AccountError('계정을 찾을 수 없습니다.', 404);
      if (Object.keys(body).length !== 1) throw new AccountError('변경할 항목을 확인해 주세요.');
      if (typeof body.active === 'boolean' && account.role === 'staff') {
        transaction(db, () => {
          db.prepare('UPDATE staff_accounts SET active=? WHERE id=?').run(Number(body.active), id);
          if (!body.active) db.prepare('DELETE FROM staff_sessions WHERE account_id=?').run(id);
        });
      } else if (body.addDiscord) {
        addDiscord(id, body.addDiscord.discordId, body.addDiscord.label);
      } else if (Object.hasOwn(body, 'removeDiscord')) {
        const value = discordId(body.removeDiscord);
        if (!value) throw new AccountError('해제할 디스코드 사용자 ID를 입력해 주세요.');
        const removed = db.prepare('DELETE FROM staff_discord_links WHERE account_id=? AND discord_id=?').run(id, value);
        if (!removed.changes) throw new AccountError('이 계정에 연결된 디스코드 ID가 아닙니다.', 409);
      } else if (Object.hasOwn(body, 'discordId')) {
        // 기존 단일 ID 변경 요청으로 여러 연결을 덮어쓰지 않는다.
        const value = discordId(body.discordId);
        transaction(db, () => {
          const current = links.all(id);
          if (current.length > 1) throw new AccountError('계정 관리 화면을 새로 열어 개별 연결을 변경해 주세요.', 409);
          if (current[0]?.discordId === value) return;
          if (current.length) db.prepare('DELETE FROM staff_discord_links WHERE account_id=?').run(id);
          if (value) addDiscord(id, value);
        });
      } else throw new AccountError('변경할 수 없는 항목입니다.');
      return get(id);
    },
  };
}
