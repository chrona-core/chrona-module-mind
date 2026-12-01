import { useEffect, useRef, useState } from 'react';
import { Button } from '@chrona/web-ui';
import { useMindLocale, type Copy, type Translate } from '../workspace-locale';
import type { DeliveryRecord } from '../core-delivery';
import { callMind, canonicalParams, deliveryDecision, errorText, object, Technical, text, titleFor, type ApplicationWrite, type Data, type MindContext } from './shared';
// Keep backend dependencies out of the standalone browser bundle. Validate the owner wire projection here.
export type DeliverySummary = Pick<DeliveryRecord, 'id' | 'pursuitId' | 'status' | 'withdrawn' | 'observation' | 'cleanup'>;
const deliveryStates = ['awaiting-worker-proof', 'coordinator-ready', 'submit-unknown', 'submitted', 'failed', 'rejected', 'withdrawn'];
const nonempty = (v: unknown): v is string => typeof v === 'string' && v.length > 0;
const sourceHash = (v: unknown): v is string => typeof v === 'string' && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(v);
const materialHash = (v: unknown): v is string => typeof v === 'string' && /^[a-f0-9]{64}$/.test(v);
const identityMatches = (v: unknown): boolean => object(v) && nonempty(v.moduleId) && sourceHash(v.hash);
const sameValue = (a: unknown, b: unknown) => canonicalParams(a) === canonicalParams(b);
function isDeliverySummary(v: unknown): v is DeliverySummary {
    return object(v) && nonempty(v.id) && nonempty(v.pursuitId) && deliveryStates.includes(v.status) && typeof v.withdrawn === 'boolean' && typeof v.observation === 'string' && typeof v.cleanup === 'string';
}
const receiptIdentity = (r: NonNullable<DeliveryRecord['receipt']>) => ({ receiptId: r.receiptId, admissionId: r.admissionId, requestKey: r.requestKey, submitter: r.submitter, members: r.members.map(({ status: _status, selected: _selected, ...m }) => m).sort((a, b) => a.name.localeCompare(b.name)) });
function deliveryRecord(v: unknown): DeliveryRecord {
    const invalid = () => { throw Error('交付记录或回执身份无效，请重新核对原记录'); };
    if (!isDeliverySummary(v) || Object.keys(v).some(key => !['id', 'pursuitId', 'revision', 'visibilityRevision', 'actionKey', 'author', 'admissionId', 'requestKey', 'worker', 'commandDigest', 'prepareDigest', 'pursuitBasis', 'materials', 'payload', 'proof', 'status', 'withdrawn', 'receipt', 'observation', 'directory', 'cleanup', 'updatedAt'].includes(key))) return invalid();
    const r = v as DeliveryRecord;
    if (![r.revision, r.visibilityRevision].every(n => Number.isInteger(n) && n >= 0) || !identityMatches(r.author) ||
        ![r.actionKey, r.admissionId, r.requestKey, r.updatedAt].every(nonempty) || ![r.commandDigest, r.prepareDigest, r.pursuitBasis].every(materialHash) ||
        !object(r.worker) || ![r.worker.executionId, r.worker.runId, r.worker.actor].every(nonempty) || !identityMatches(r.worker.principal) ||
        !Array.isArray(r.materials) || !r.materials.length || r.materials.length > 4 || r.materials.some(m => !object(m) || !nonempty(m.name) || !materialHash(m.materialDigest) || (m.baseline !== undefined && (!object(m.baseline) || !nonempty(m.baseline.moduleId) || !sourceHash(m.baseline.expectedActiveHash)))) || new Set(r.materials.map(m => m.name)).size !== r.materials.length ||
        !Array.isArray(r.proof) || r.proof.some(p => !object(p) || !nonempty(p.callId) || !r.materials.some(m => m.name === p.name && m.materialDigest === p.materialDigest)) || new Set(r.proof.map(p => p.name)).size !== r.proof.length ||
        !Array.isArray(r.directory) || r.directory.some(m => !object(m) || ![m.id, m.name, m.status].every(nonempty) || (m.activeHash !== null && !sourceHash(m.activeHash)))) return invalid();
    if (r.withdrawn ? r.payload !== null : !object(r.payload)) return invalid();
    if (r.status === 'withdrawn' && (!r.withdrawn || r.receipt !== null) || ['submitted', 'rejected'].includes(r.status) && r.receipt === null || ['coordinator-ready', 'awaiting-worker-proof', 'submit-unknown', 'failed'].includes(r.status) && r.receipt !== null) return invalid();
    if (r.payload) {
        const p = r.payload;
        if (p.pursuitId !== r.pursuitId || p.expectedRevision !== r.revision || p.expectedVisibilityRevision !== r.visibilityRevision || p.actionKey !== r.actionKey || p.admissionId !== r.admissionId || p.requestKey !== r.requestKey || !sameValue(p.author, r.author) ||
            !Array.isArray(p.criteria) || !p.criteria.length || !p.criteria.every(nonempty) || !Array.isArray(p.items) || p.items.length !== r.materials.length ||
            new Set(p.items.map(i => i.name)).size !== p.items.length || new Set(p.items.map(i => i.dir)).size !== p.items.length || p.items.some(i => !object(i) || !/^packages\/[a-z][a-z0-9-]{0,63}\/source$/.test(i.dir) || !r.materials.some(m => m.name === i.name && m.materialDigest === i.materialDigest && sameValue(m.baseline,i.baseline)) || !object(i.intent) || !Array.isArray(i.intent.changes) || !i.intent.changes.length || !i.intent.changes.every(nonempty) || !Array.isArray(i.intent.preserves) || !i.intent.preserves.every(nonempty))) return invalid();
    }
    if (r.status === 'coordinator-ready' && (r.withdrawn || r.proof.length !== r.materials.length)) return invalid();
    if (r.receipt !== null) {
        const receipt = r.receipt;
        if (!object(receipt) || !['submitted', 'rejected'].includes(r.status) || (r.status === 'rejected') !== (receipt.state === 'rejected') || !nonempty(receipt.receiptId) || receipt.admissionId !== r.admissionId || receipt.requestKey !== r.requestKey || !sameValue(receipt.submitter, r.author) || !['submitted', 'pending_approval', 'approved', 'rejected'].includes(receipt.state) || (receipt.approvalId !== null && !nonempty(receipt.approvalId)) ||
            !Array.isArray(receipt.members) || receipt.members.length !== r.materials.length || new Set(receipt.members.map(m => m.name)).size !== receipt.members.length || receipt.members.some(m => !object(m) || ![m.moduleId, m.versionId].every(nonempty) || !sourceHash(m.hash) || (m.expectedActiveHash !== null && !sourceHash(m.expectedActiveHash)) || typeof m.selected !== 'boolean' || !['building', 'testing', 'pending_review', 'approved', 'rejected'].includes(m.status) || !r.materials.some(i => i.name === m.name && i.materialDigest === m.materialDigest && m.expectedActiveHash === (i.baseline?.expectedActiveHash ?? null) && (!i.baseline || m.moduleId === i.baseline.moduleId)))) return invalid();
    }
    return r;
}
function matchDelivery(result: unknown, original: DeliveryRecord, operation: 'submit' | 'reconcile' | 'withdraw') {
    const r = deliveryRecord(result);
    // A stale/mismatched response must never unlock the next effect or claim success.
    if (['id', 'pursuitId', 'revision', 'visibilityRevision', 'actionKey', 'author', 'admissionId', 'requestKey', 'worker', 'commandDigest', 'prepareDigest', 'pursuitBasis', 'materials', 'proof'].some(key => !sameValue(r[key as keyof DeliveryRecord], original[key as keyof DeliveryRecord])) ||
        (original.withdrawn && !r.withdrawn) || (!r.withdrawn && !sameValue(r.payload, original.payload)) ||
        (original.receipt && (!r.receipt || !sameValue(receiptIdentity(original.receipt), receiptIdentity(r.receipt))))) throw Error('交付回复与审阅的原始材料或回执不一致');
    if (original.status === 'submit-unknown' && !r.receipt && r.status !== 'submit-unknown') throw Error('原提交仍未知，必须保留同一回执的核对入口');
    if (operation === 'submit' && (!r.receipt || !['submitted', 'rejected'].includes(r.status)) || operation === 'withdraw' && (!r.withdrawn || r.payload !== null) || operation === 'reconcile' && (original.status === 'submit-unknown' || original.receipt) && !r.receipt && r.status !== 'submit-unknown') throw Error('交付结果尚未得到原回执确认');
    return r;
}
const deliveryCopy: Record<string, Copy> = { 'awaiting-worker-proof': '等待材料证明', 'coordinator-ready': '等待你审阅提交', 'submit-unknown': '原提交结果未知', submitted: '已有提交回执', failed: '提交失败', rejected: '交付已被拒绝', withdrawn: '已撤回' };
export const deliveryLabel = (t: Translate, r: DeliverySummary) => t(r.withdrawn ? (r.status === 'submit-unknown' ? '已撤回，原提交仍未知' : '已撤回') : deliveryCopy[r.status] ?? '尚待核对');
const receiptLabel: Record<string, Copy> = { submitted: '已提交', pending_approval: '等待审批', approved: '已批准', rejected: '已拒绝', building: '正在构建', testing: '正在检查', pending_review: '等待审阅' };
function DeliveryMaterial({ record: r }: { record: DeliveryRecord }) {
    const { t } = useMindLocale();
    return <><p className="mind-tag">{deliveryLabel(t, r)}</p>
        {r.receipt?.state === 'pending_approval' && r.receipt.approvalId && <p><a href={`/?approval=${encodeURIComponent(r.receipt.approvalId)}`}>{t('打开审批')}</a></p>}
        <Technical summary={t('版本、材料与执行记录')} facts={{ '交付 ID': r.id, '原事项 ID': r.pursuitId, '请求 ID': r.requestKey, '执行 ID': r.worker.executionId, 'Run ID': r.worker.runId, 'Author 应用与精确版本': `${r.author.moduleId}\n${r.author.hash}`, '状态': deliveryLabel(t, r), '清理情况': `${t(r.cleanup.startsWith('deferred') ? '清理仍待完成。' : r.withdrawn ? '内容已撤回，保留必要核对记录。' : '材料仍保留。')}\n${r.cleanup}` }}/>
        {r.materials.map(m => { const item = r.payload?.items.find(i => i.name === m.name); return <article className="mind-delivery-material" key={m.name}><h5>{t(m.baseline ? '修改应用：{0}' : '新增应用：{0}', m.name)}</h5><Technical summary={t('源码与材料证明')} facts={{ '基于版本': m.baseline?.expectedActiveHash, '精确材料摘要': m.materialDigest, '源码路径': item?.dir, '材料证明调用': r.proof.filter(p => p.name === m.name).map(p => p.callId).join('\n') }}/>{item && <><p>{t('预期改动')}</p><ul>{item.intent.changes.map((v, i) => <li key={i}>{v}</li>)}</ul><p>{t('必须保留')}</p>{item.intent.preserves.length ? <ul>{item.intent.preserves.map((v, i) => <li key={i}>{v}</li>)}</ul> : <p>{t('未声明')}</p>}</>}</article>; })}
        {r.payload ? <><h5>{t('怎样确认改好')}</h5><ul>{r.payload.criteria.map((v, i) => <li key={i}>{v}</li>)}</ul></> : <p>{t('源码路径、改动意图和验收条件已撤回。')}</p>}
        <details><summary>{t('提交、审批与启用记录')}</summary><h5>{t('原提交回执')}</h5>{r.receipt ? <><p>{t('回执 ID：')}<code>{r.receipt.receiptId}</code> · {t(receiptLabel[r.receipt.state] ?? '未知')}</p><p>{t('审批 ID：')}<code>{r.receipt.approvalId ?? t('尚无')}</code></p>{r.receipt.members.map(m => <article key={m.name}><a href={`/apps/${encodeURIComponent(m.moduleId)}`}>{t('查看应用与审批')}</a><p>{m.name} · {t(receiptLabel[m.status] ?? '未知')} · {m.selected ? t('已选定') : t('尚未选定')}</p><p>{t('精确版本：')}<code>{m.hash}</code></p><p>{t('材料摘要：')}<code>{m.materialDigest}</code></p><p>{t('目录核对：')}{r.directory.some(d => d.id === m.moduleId && d.name === m.name && d.activeHash === m.hash && d.status === 'active' && m.selected) ? t('精确版本已激活；原目标仍待核验。') : t('尚未证实此精确版本已激活。')}</p></article>)}</> : <p>{r.status === 'submit-unknown' ? t('提交结果未知，只能查询原回执，不能再次提交。') : t('尚无已确认的提交回执。')}</p>}
        </details><p className="mind-muted">{t('启用后仍须核对实际效果。撤回材料不会撤销已发生的效果。')}</p></>;
}
export function Deliveries({ context, busy, uncertain, write, refresh, reconcilingId, pursuits = [], pursuitId, decisionsOnly = false }: { context: MindContext; busy: boolean; uncertain: boolean; write: ApplicationWrite; refresh: number; reconcilingId?: string; pursuits?: Data[]; pursuitId?: string; decisionsOnly?: boolean }) {
    const { t, message } = useMindLocale();
    const [items, setItems] = useState<DeliverySummary[] | null>(null), [cursor, setCursor] = useState<string | null>(null);
    const [loading, setLoading] = useState(true), [error, setError] = useState('');
    const [selected, setSelected] = useState<string | null>(null), [detail, setDetail] = useState<DeliveryRecord | null>(null), [reading, setReading] = useState(false), [detailError, setDetailError] = useState('');
    const [review, setReview] = useState<'submit' | 'withdraw' | null>(null), [confirmed, setConfirmed] = useState(false);
    const alive = useRef(true), generation = useRef(0), detailGeneration = useRef(0), contextRef = useRef(context);
    contextRef.current = context;
    useEffect(() => { alive.current = true; return () => { alive.current = false; generation.current++; detailGeneration.current++; }; }, []);
    const api = (operation: string, fields: Data = {}) => callMind(contextRef.current, 'delivery', { input: JSON.stringify({ operation, ...fields }) });
    function report(e: unknown, event: string) { console.error(JSON.stringify({ component: 'mind-workspace', event, error: { name: e instanceof Error ? e.name : 'UnknownError', message: errorText(e).slice(0, 512) } })); }
    async function load(after?: string) {
        const current = ++generation.current;
        setLoading(true); setError('');
        if (!after) { setItems(null); setCursor(null); }
        try {
            const result = await api('list', { limit: 20, ...(pursuitId ? { pursuitId } : {}), ...(after ? { after } : {}) });
            if (!Array.isArray(result.items) || !result.items.every(isDeliverySummary) || new Set(result.items.map(i => i.id)).size !== result.items.length || (result.nextCursor !== null && (!nonempty(result.nextCursor) || !result.items.length || result.nextCursor !== result.items.at(-1)?.id || (after && result.nextCursor <= after))) || (after && result.items.some(i => i.id <= after))) throw Error('交付列表返回内容无效');
            if (alive.current && current === generation.current) { setItems(previous => after ? [...(previous ?? []), ...result.items] : result.items); setCursor(result.nextCursor); }
        } catch (e) { report(e, 'delivery-list-failed'); if (alive.current && current === generation.current) setError(errorText(e)); }
        finally { if (alive.current && current === generation.current) setLoading(false); }
    }
    async function open(id: string) {
        const current = ++detailGeneration.current;
        setSelected(id); setDetail(null); setReading(true); setDetailError(''); setReview(null); setConfirmed(false);
        try {
            const r = deliveryRecord(await api('detail', { id }));
            if (r.id !== id || items?.some(i => i.id === id && i.pursuitId !== r.pursuitId)) throw Error('交付详情与所选事项不一致');
            if (alive.current && current === detailGeneration.current) setDetail(r);
        } catch (e) { report(e, 'delivery-detail-failed'); if (alive.current && current === detailGeneration.current) setDetailError(errorText(e)); }
        finally { if (alive.current && current === detailGeneration.current) setReading(false); }
    }
    useEffect(() => { void load(); if (selected && !busy && !uncertain) void open(selected); }, [refresh]);
    function act(operation: 'submit' | 'reconcile' | 'withdraw') {
        if (!detail || busy || (uncertain && !(operation === 'withdraw' && canWithdraw)) || (operation !== 'reconcile' && (!confirmed || review !== operation))) return;
        const original = detail;
        const args = (op: string) => ({ input: JSON.stringify({ operation: op, id: original.id }) });
        const validate = (op: typeof operation) => (result: Data) => { matchDelivery(result, original, op); };
        setConfirmed(false);
        void write('delivery', args(operation), '已核对交付记录；状态以原回执为准，原目标仍待核验。', result => {
            if (!alive.current) return;
            detailGeneration.current++; setDetail(deliveryRecord(result)); setSelected(original.id); setReview(null); setConfirmed(false); void load();
        }, true, validate(operation), operation !== 'withdraw' ? { args: args('reconcile'), validate: validate('reconcile'), id: original.id, onUncertain: () => { if (alive.current) { setDetail(operation === 'submit' ? { ...original, status: 'submit-unknown' } : original); setReview(null); setConfirmed(false); } } } : undefined);
    }
    const canWithdraw = uncertain && reconcilingId === detail?.id && detail?.status === 'submit-unknown';
    const title = (id: string | undefined) => titleFor(t, text(pursuits.find(p => p.id === id)?.goal));
    const locked = busy || uncertain, reviewLocked = busy || (uncertain && !(canWithdraw && review === 'withdraw'));
    const entries = decisionsOnly ? items?.filter(deliveryDecision) : items;
    const reload = <Button variant="outline" disabled={loading || busy} onClick={() => void load()}>{t('重新读取交付列表')}</Button>;
    return <section className={decisionsOnly ? 'mind-deliveries mind-delivery-decisions' : 'mind-deliveries'} aria-label={t('能力交付审阅')}>
        {!decisionsOnly && <div className="mind-section-heading">{!pursuitId && <h3>{t('候选改动')}</h3>}{reload}</div>}
        {loading && <p role="status">{t('正在读取交付记录…')}</p>}
        {error && <div role="alert"><p>{message(error)}</p>{decisionsOnly && reload}</div>}
        {!loading && entries?.length === 0 && !error && !cursor && <p className="mind-muted">{t('暂无候选改动。')}</p>}
        <div className={decisionsOnly ? 'mind-actions' : 'mind-cards'}>{entries?.map(r => decisionsOnly
            ? <Button key={r.id} variant="default" disabled={locked} onClick={() => void open(r.id)}>{t(r.status === 'submit-unknown' ? '核对原提交' : '审阅材料与回执')}</Button>
            : <article className="mind-card" key={r.id}><h4>{title(r.pursuitId)}</h4><p className="mind-tag">{deliveryLabel(t, r)}</p><Technical facts={{ '交付 ID': r.id, '原事项 ID': r.pursuitId }}/>{r.cleanup.startsWith('deferred') && <p className="mind-blocker">{t('清理仍待完成：{0}', r.cleanup)}</p>}<Button variant="outline" disabled={locked} onClick={() => void open(r.id)} aria-label={t('审阅交付 {0}', r.id)}>{t('审阅材料与回执')}</Button></article>)}</div>
        {cursor && <Button variant="outline" disabled={loading || busy} onClick={() => void load(cursor)}>{t('加载更多交付')}</Button>}
        {selected && <section className="mind-delivery-review" aria-label={t('交付材料与回执')}><div className="mind-section-heading"><h4>{t('{0} · 改动与检查', title(detail?.pursuitId ?? pursuitId))}</h4><Button variant="outline" disabled={locked || reading} onClick={() => void open(selected)}>{t('重新读取此交付')}</Button><Button variant="outline" disabled={locked} onClick={() => { detailGeneration.current++; setSelected(null); setDetail(null); setReview(null); }}>{t('关闭交付详情')}</Button></div>
            {reading && <p role="status">{t('正在读取冻结的交付材料…')}</p>}{detailError && <p role="alert">{message(detailError)}</p>}{detail && <><DeliveryMaterial record={detail}/><div className="mind-actions">
            {!detail.withdrawn && detail.status === 'coordinator-ready' && !review && <Button variant="outline" disabled={locked} onClick={() => { setReview('submit'); setConfirmed(false); }}>{t('审阅后提交此材料')}</Button>}
            {(detail.status === 'submit-unknown' || detail.receipt) && <Button variant="outline" disabled={locked} onClick={() => act('reconcile')}>{t('查询原提交回执')}</Button>}
            {!detail.withdrawn && !review && <Button variant="outline" disabled={busy || (uncertain && !canWithdraw)} onClick={() => { setReview('withdraw'); setConfirmed(false); }}>{t('撤回交付材料')}</Button>}</div>
            {review && <div className="mind-delivery-confirm"><h5>{review === 'submit' ? t('确认提交以上冻结材料') : t('确认撤回以上交付')}</h5><label className="mind-toggle"><input type="checkbox" disabled={reviewLocked} checked={confirmed} onChange={e => setConfirmed(e.target.checked)}/>{review === 'submit' ? t('我已审阅此精确版本的源码、改动与验收条件，确认提交。') : t('确认撤回材料；未知提交继续核对原回执，已发生的效果不会撤销。')}</label><div className="mind-actions"><Button variant="outline" disabled={reviewLocked} onClick={() => { setReview(null); setConfirmed(false); }}>{t('取消交付操作')}</Button><Button variant={review === 'submit' ? 'primary' : 'danger'} disabled={reviewLocked || !confirmed} onClick={() => act(review)}>{review === 'submit' ? t('确认提交精确材料') : t('确认撤回交付')}</Button></div></div>}</>}
        </section>}
    </section>;
}
