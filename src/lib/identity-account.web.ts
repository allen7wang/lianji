import type { SQLiteDatabase } from 'expo-sqlite';
import { exportAccountState, hydrateAccountState, type AccountState } from './account-state';
import type { AccountStatus } from './identity-account';

const meta = (key: string) => typeof document !== 'undefined' ? document.querySelector<HTMLMetaElement>(`meta[name="${key}"]`)?.content ?? '' : '';
export const isAccountEdition = () => meta('identity-app') === 'lianji';
let status: AccountStatus = { phase: isAccountEdition() ? 'loading' : 'local', email: '', message: '', pending: 0, hasDraft: false };
const listeners = new Set<() => void>();
export const accountStatus = () => status;
export const subscribeAccount = (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; };
const update = (patch: Partial<AccountStatus>) => { status = { ...status, ...patch }; for (const listener of listeners) listener(); };
const context = meta('identity-context');
const tab = isAccountEdition() ? crypto.randomUUID() : '';
let revision = -1;
let lease = false;
let draft: AccountState | null = null;
let queue: Promise<unknown> = Promise.resolve();
let interval: ReturnType<typeof setInterval> | undefined;
let initializedDb: SQLiteDatabase | null = null;
let confirmed: AccountState | null = null;
const stable = (value: unknown): string => JSON.stringify(value, (_key,v) => v && typeof v === "object" && !Array.isArray(v) ? Object.fromEntries(Object.entries(v).sort(([a],[b])=>a<b?-1:a>b?1:0)) : v);

class RequestError extends Error { constructor(message: string, readonly status: number) { super(message); } }
type Envelope = { context: string; revision: number; state: AccountState; mutation?: string };

function closeAccess() {
  lease = false; draft = null; if (interval) clearInterval(interval);
  update({phase:'signed-out',email:'',message:'登录已变化，请重新进入。',hasDraft:false});
  location.replace('/signed-out');
}
async function request<T>(path: string, init: RequestInit = {}, { retry = true, parse = true } = {}): Promise<T> {
  for (let attempt = 0; attempt < (retry ? 2 : 1); attempt++) {
    try {
      const res = await fetch(path, { ...init, credentials:'same-origin', cache:'no-store',
        signal: init.signal ?? AbortSignal.timeout(30000),
        headers: { ...init.headers, 'X-Study-Context': context, 'X-Trail-Tab': tab } });
      if (res.status === 401 || res.status === 403) { closeAccess(); throw new RequestError('登录已变化，请重新进入。',res.status); }
      if (!res.ok) { const body = await res.json().catch(() => null); throw new RequestError(body?.error ?? '账号服务暂时不可用。', res.status); }
      return (parse ? await res.json() : null) as T;
    } catch (error) {
      if (!retry || attempt || status.phase === 'signed-out' || error instanceof RequestError && error.status < 500) throw error;
    }
  }
  throw new Error('账号服务暂时不可用。');
}
function envelope(value: Envelope): Envelope {
  if (value?.context !== context || !Number.isSafeInteger(value.revision) || value.revision < 0 || !value.state) throw new Error('无法确认账号记录。');
  return value;
}
async function acquire() {
  const result = envelope(await request<Envelope>('/api/edit-lease', { method:'POST' }));
  lease = true;
  return result;
}
export async function releaseAccount() {
  if (!isAccountEdition() || status.pending) return;
  update({phase:'blocked',message:'正在释放编辑权…'});
  await queue.catch(()=>{});
  if (lease) {
    try { await request('/api/edit-lease',{ method:'DELETE',keepalive:true },{ retry:false,parse:false }); }
    catch { /* server lease expires automatically */ }
  }
  lease = false;
  update({phase:'blocked',message:'已释放编辑权。重新打开可继续使用本账号。'});
}
function lock(message: string, phase: 'failed' | 'blocked' = 'failed') {
  if (interval) clearInterval(interval);
  if (status.phase !== 'signed-out') update({ phase, message, hasDraft: draft !== null });
}
export async function initializeAccount(db: SQLiteDatabase) {
  if (!isAccountEdition() || initializedDb === db) return;
  if (initializedDb) { lock('账号页面已重建，请重新打开。','blocked'); return; }
  initializedDb = db;
  try {
    if (!context) throw new Error('缺少账号会话，请重新登录。');
    const account = await request<{email:string;issuer:string;subject:string}>('/api/account');
    if (!account.email || !account.subject || !account.issuer || account.email !== meta('identity-email')) throw new Error('无法确认当前账号。');
    update({email:account.email});
    const initial = await acquire();
    await hydrateAccountState(db, initial.state);
    revision = initial.revision;
    confirmed = initial.state;
    update({phase:'ready',message:'数据保存在当前账号'});
    const refresh = () => {
      if (status.phase !== 'ready' || status.pending) return;
      // Serialize refresh with edits; no interleaved renewal can overwrite a newer revision.
      const task = queue.catch(() => {}).then(async () => {
        if (status.phase !== 'ready') return;
        try { if ((await acquire()).revision !== revision) lock('账号记录已在其他页面更新，请重新打开。','blocked'); }
        catch { lock('编辑权已失效，请重新打开。','blocked'); }
      });
      queue = task;
    };
    interval = setInterval(refresh, 30000);
    document.addEventListener('visibilitychange', () => { if (!document.hidden) refresh(); });
    window.addEventListener('pageshow', event => { if (event.persisted) location.reload(); });
    window.addEventListener('pagehide', () => {
      if (lease && !status.pending) void request('/api/edit-lease',{method:'DELETE',keepalive:true},{retry:false,parse:false}).catch(()=>{});
    });
    window.addEventListener('beforeunload', e => {
      if (status.pending || draft) { e.preventDefault(); e.returnValue = ''; }
    });
  } catch (error) {
    lock(error instanceof RequestError && error.status === 423 ? '另一页面正在编辑。同一账号仅允许一个页面编辑；请先在旧页面释放编辑权。' : '无法安全读取账号记录，请重新打开。', 'blocked');
  }
}
export function accountWrite<T>(db: SQLiteDatabase, operation: () => Promise<T>): Promise<T> {
  if (!isAccountEdition()) return operation();
  if (status.phase !== 'ready') return Promise.reject(new Error('账号暂不可编辑，请重新打开。'));
  update({pending:status.pending+1});
  const run = queue.catch(() => {}).then(async () => {
    if (status.phase !== 'ready') throw new Error('账号暂不可编辑。');
    try {
      if ((await acquire()).revision !== revision) throw new Error('账号记录已发生变化。');
    } catch (error) { lock('无法取得当前编辑权，请重新打开。','blocked'); throw error; }
    let result: T;
    try { result = await operation(); }
    catch (error) {
      // The original action can consist of multiple SQL writes. Never continue from an
      // uncertain in-memory result after an exception; preserve a recovery export.
      if (status.phase === 'ready') {
        try { draft = await exportAccountState(db); } catch { draft = null; }
        if (draft && confirmed && stable(draft) === stable(confirmed)) draft = null;
        else lock('本次操作未确认保存，请导出记录或重新打开。');
      }
      throw error;
    }
    try {
      draft = await exportAccountState(db);
      const mutation = crypto.randomUUID();
      const body = JSON.stringify({ revision, state:draft, mutation });
      const saved = envelope(await request<Envelope>('/api/state',{method:'PUT',headers:{'Content-Type':'application/json'},body}));
      if (saved.revision !== revision + 1 || saved.mutation !== mutation) throw new Error('保存回执无效。');
      revision = saved.revision;
      confirmed = saved.state;
      draft = null;
      return result;
    } catch (error) {
      if (status.phase === 'ready') lock('服务器未确认保存。可导出本次备份，再重新打开。');
      throw error;
    }
  }).finally(() => update({pending:Math.max(0,status.pending-1)}));
  queue = run;
  return run;
}
export function accountRead<T>(operation: () => Promise<T>): Promise<T> {
  if (!isAccountEdition()) return operation();
  const run = queue.catch(()=>{}).then(() => {
    if (status.phase !== 'ready') throw new Error('账号暂不可读取。');
    return operation();
  });
  queue = run;
  return run;
}
export function reopenAccount() {
  if (status.pending) return;
  void (async () => {
    if (lease) await releaseAccount();
    // The router can change its stack when the private tree is unmounted.
    // Reopen from the authenticated home instead of retaining a stale route.
    location.replace('/');
  })();
}
export async function logoutAccount() {
  if (!isAccountEdition() || status.pending || draft) return;
  try {
    if (lease) await releaseAccount();
    await request('/logout',{method:'POST'},{retry:false,parse:false});
    closeAccess();
  } catch { lock('未能确认退出，请重试。'); }
}
export function exportAccountDraft() {
  if (!draft || status.phase === 'signed-out') return;
  const blob = new Blob([JSON.stringify({ ...draft.backup, exportedAt:new Date().toISOString() })], {type:'application/json'});
  const a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = 'lianji-unconfirmed-backup.json'; a.click();
  setTimeout(()=>URL.revokeObjectURL(a.href),10000);
}
