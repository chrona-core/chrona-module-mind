import { useEffect, useRef, useState } from 'react';
import { Button, Input, Textarea } from '@chrona/web-ui';
import { useMindLocale } from '../workspace-locale';
import type { ApplicationAdapter, ApplicationGrantInput } from '../core-application';
import { callMindValue, canonicalParams, Empty, errorText, object, type ApplicationWrite, type MindContext } from './shared';
function isApplication(value: unknown): value is ApplicationAdapter {
    return object(value) && ['id', 'moduleId', 'activeHash', 'tool', 'description', 'grantedBy', 'grantedAt'].every(key => typeof value[key] === 'string' && value[key].length > 0)
        && value.effect === 'read' && object(value.params) && ['owner', 'builtin'].includes(value.source)
        && (value.revokedAt === undefined || (typeof value.revokedAt === 'string' && value.revokedAt.length > 0));
}
function ApplicationTarget({ adapter }: { adapter: ApplicationGrantInput }) {
    const { t } = useMindLocale();
    return <dl className="mind-application-target"><dt>{t('应用 ID')}</dt><dd><code>{adapter.moduleId}</code></dd><dt>{t('精确版本')}</dt><dd><code>{adapter.activeHash}</code></dd><dt>{t('工具')}</dt><dd><code>{adapter.tool}</code></dd><dt>{t('允许的操作')}</dt><dd>{t('只读')}</dd><dt>{t('固定参数')}</dt><dd><pre>{JSON.stringify(adapter.params, null, 2)}</pre></dd><dt>{t('读取范围说明')}</dt><dd>{adapter.description}</dd></dl>;
}
export function Applications({ context, busy, uncertain, write, refresh }: { context: MindContext; busy: boolean; uncertain: boolean; write: ApplicationWrite; refresh: number }) {
    const { t, message } = useMindLocale();
    const [adapters, setAdapters] = useState<ApplicationAdapter[] | null>(null);
    const [loading, setLoading] = useState(true), [error, setError] = useState(''), [inputError, setInputError] = useState('');
    const [draft, setDraft] = useState({ moduleId: '', activeHash: '', tool: '', params: '{}', description: '' });
    const [review, setReview] = useState<{ operation: 'grant'; adapter: ApplicationGrantInput } | { operation: 'revoke'; adapter: ApplicationAdapter } | null>(null);
    const [confirmed, setConfirmed] = useState(false);
    const generation = useRef(0), alive = useRef(true), contextRef = useRef(context);
    contextRef.current = context;
    useEffect(() => { alive.current = true; return () => { alive.current = false; generation.current++; }; }, []);
    async function load() {
        const current = ++generation.current;
        setLoading(true); setError(''); setAdapters(null);
        try {
            const result = await callMindValue(contextRef.current, 'applications', { input: JSON.stringify({ operation: 'list' }) });
            if (!Array.isArray(result) || !result.every(isApplication) || result.some(a => a.revokedAt) || new Set(result.map(a => a.id)).size !== result.length)
                throw Error('应用读取列表返回内容无效，请重新读取');
            if (alive.current && current === generation.current) setAdapters(result);
        } catch (e) {
            console.error(JSON.stringify({ component: 'mind-workspace', event: 'applications-list-failed', error: { name: e instanceof Error ? e.name : 'UnknownError', message: errorText(e) } }));
            if (alive.current && current === generation.current) setError(errorText(e));
        } finally {
            if (alive.current && current === generation.current) setLoading(false);
        }
    }
    useEffect(() => { void load(); }, [refresh]);
    function prepare() {
        setInputError('');
        let params: unknown;
        try { params = JSON.parse(draft.params, (_key, value: unknown) => {
            if (typeof value === 'number' && !Number.isFinite(value)) throw Error('Non-finite parameter');
            return value;
        }); }
        catch (e) {
            console.error(JSON.stringify({ component: 'mind-workspace', event: 'applications-params-invalid', error: { name: e instanceof Error ? e.name : 'UnknownError' } }));
            setInputError('固定参数须为有效的 JSON 对象。'); return;
        }
        if (!object(params)) { setInputError('固定参数须为 JSON 对象，不能是数组或空值。'); return; }
        const bytes = (value: string) => new TextEncoder().encode(value).length;
        if (['moduleId', 'activeHash', 'tool'].some(key => !draft[key as keyof typeof draft].trim() || bytes(draft[key as keyof typeof draft]) > 256)) {
            setInputError('请填写应用 ID、精确版本和工具，各不超过 256 字节。'); return;
        }
        if (!draft.description.trim() || bytes(draft.description) > 1024 || bytes(JSON.stringify(params)) > 8192) {
            setInputError('请填写读取范围说明（最多 1024 字节）；固定参数最多 8 KiB。'); return;
        }
        setReview({ operation: 'grant', adapter: { moduleId: draft.moduleId, activeHash: draft.activeHash, tool: draft.tool, effect: 'read', params, description: draft.description } });
        setConfirmed(false);
    }
    function submit() {
        if (!review || !confirmed || busy || uncertain) return;
        const { adapter, operation } = review;
        const payload = operation === 'grant' ? { operation, moduleId: adapter.moduleId, activeHash: adapter.activeHash, tool: adapter.tool, effect: 'read', params: adapter.params, description: adapter.description }
            : { operation, adapterId: (adapter as ApplicationAdapter).id };
        void write('applications', { input: JSON.stringify(payload) }, operation === 'grant' ? '已允许这项经过审阅的应用读取。' : '已撤销这项应用读取。', () => {
            if (!alive.current) return;
            setReview(null); setConfirmed(false); void load();
        }, true, result => {
            // Only an authoritative adapter for this exact request confirms the change.
            if (result.status !== undefined || result.outcome !== undefined || !isApplication(result) || result.source !== 'owner' ||
                (operation === 'grant' ? !!result.revokedAt || result.moduleId !== adapter.moduleId || result.activeHash !== adapter.activeHash || result.tool !== adapter.tool || result.description !== adapter.description || canonicalParams(result.params) !== canonicalParams(adapter.params)
                    : result.id !== (adapter as ApplicationAdapter).id || !result.revokedAt))
                throw Error('应用读取变更尚未确认，请核对或重试原请求');
        });
    }
    const locked = busy || uncertain;
    return <section className="mind-applications" aria-label={t('已审阅的应用读取')}><div className="mind-section-heading"><div><h3>{t('已审阅的应用读取')}</h3><p className="mind-muted">{t('读取绑定应用版本、工具和参数。模型不能授予权限。')}</p></div><Button variant="outline" disabled={loading || busy} onClick={() => void load()}>{t('重新读取应用列表')}</Button></div>
        {loading && <p role="status">{t('正在读取获准的应用…')}</p>}{error && <p role="alert" className="mind-alert">{message(error)}</p>}
        {adapters?.length === 0 && <Empty>{t('尚无获准的应用读取。')}</Empty>}
        <div className="mind-cards">{adapters?.map(adapter => <article className="mind-card" key={adapter.id}><h4>{adapter.description}</h4><p className="mind-tag">{adapter.source === 'builtin' ? t('内置已审阅读取') : t('你已授权的读取')}</p><ApplicationTarget adapter={adapter}/><p className="mind-muted">{t('授权 ID：')}<code>{adapter.id}</code></p>{adapter.source === 'owner' && <Button variant="outline" disabled={locked} onClick={() => { setReview({ operation: 'revoke', adapter }); setConfirmed(false); }}>{t('撤销此读取')}</Button>}</article>)}</div>
        {!review ? <form className="mind-application-form" onSubmit={e => { e.preventDefault(); if (!locked) prepare(); }}><fieldset disabled={locked}><legend>{t('添加已审阅的读取')}</legend><p className="mind-muted">{t('确认此工具仅进行有界、可安全重复的读取。勿填写凭据。')}</p>{([['moduleId', '应用 ID'], ['activeHash', '精确版本'], ['tool', '工具'], ['description', '读取范围说明']] as const).map(([key, title]) => <label className="mind-field" key={key}>{t(title)}<Input aria-label={t(title)} value={draft[key]} onChange={e => setDraft({ ...draft, [key]: e.target.value })}/></label>)}<label className="mind-field">{t('固定参数（JSON 对象）')}<Textarea aria-label={t('固定参数（JSON 对象）')} rows={4} value={draft.params} onChange={e => setDraft({ ...draft, params: e.target.value })}/></label><p>{t('允许的操作：只读')}</p>{inputError && <p role="alert">{message(inputError)}</p>}<Button type="submit" variant="outline" disabled={locked}>{t('审阅此读取')}</Button></fieldset></form>
        : <section className="mind-application-review" aria-label={t('确认应用读取变更')}><h4>{review.operation === 'grant' ? t('确认允许这项读取？') : t('确认撤销这项读取？')}</h4><ApplicationTarget adapter={review.adapter}/>{review.operation === 'revoke' && <p>{t('授权 ID：')}<code>{review.adapter.id}</code></p>}<label className="mind-toggle"><input type="checkbox" disabled={locked} checked={confirmed} onChange={e => setConfirmed(e.target.checked)}/>{review.operation === 'grant' ? t('我已审阅源码，允许此精确版本按以上参数只读。') : t('我确认撤销上述授权 ID 的读取权限。')}</label><div className="mind-actions"><Button variant="outline" disabled={locked} onClick={() => { setReview(null); setConfirmed(false); }}>{t('返回修改')}</Button><Button variant={review.operation === 'grant' ? 'primary' : 'danger'} disabled={locked || !confirmed} onClick={submit}>{review.operation === 'grant' ? t('确认允许读取') : t('确认撤销读取')}</Button></div></section>}
    </section>;
}
