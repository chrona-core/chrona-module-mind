import { useEffect, useRef, useState, useId } from 'react';
import { ChevronRight, Settings2 } from 'lucide-react';
import { ActionOption, AlertDialog, Badge, Button, Composer, DecisionCard, Input, ItemRow, PageHeader, PageShell, ScrollArea, Select, Sheet, SplitWorkspace, Tabs, Textarea, Time, useConfirmation, useLocation, useModuleEvent, useModuleQuery, useUnsavedChanges } from '@chrona/web-ui';
import { useMindLocale, type Copy } from '../workspace-locale';
import { MemoryView } from './MemoryView';
import { MindSettingsView } from './MindSettingsView';
import { OverviewAndPursuits } from './OverviewAndPursuits';
import { Deliveries, deliveryLabel, type DeliverySummary } from './Deliveries';
import { resultExcerpt } from './Results';
import { PursuitDetail } from './PursuitDetail';
import { callMind, closed, complete, deliveryDecision, editableSettings, errorText, list, MindCallError, object, selectMindRecord, taskStatus, text, titleFor, userActionableWait, type Data, type MindContext, type MindProps, type WriteRecovery } from './shared';
export function MindApp({ context }: {
    context: MindContext;
}) {
    const { t, date, message } = useMindLocale();
    const route = useLocation();
    const reportParams = new URL(route, 'https://mind.local').searchParams;
    const [view, setView] = useState<MindProps['view']>(context.props?.view === 'improvements' ? 'overview' : context.props?.view ?? 'overview');
    const [additionalItems, setAdditionalItems] = useState<Data[]>([]);
    const [nextCursor, setNextCursor] = useState<string | null>(null);
    const loadedPages = useRef(0);
    const overviewQuery = useModuleQuery('overview', {}, { select: selectMindRecord, retry: false });
    const overview = overviewQuery.data;
    const [understanding, setUnderstanding] = useState<Data | null>(null), [settings, setSettings] = useState<Data | null>(null);
    const [loadingMore, setLoadingMore] = useState(false), [error, setError] = useState(''), [notice, setNotice] = useState(''), [busy, setBusy] = useState(false);
    const loading = overviewQuery.isLoading || loadingMore;
    const [cleanup, setCleanup] = useState<Copy | null>(null);
    const [selected, setSelected] = useState<Data | null>(null);
    const detailQuery = useModuleQuery('detail', { id: selected?.id }, {
        enabled: !!selected, placeholderData: undefined, select: selectMindRecord, retry: false, gcTime: 0,
    });
    const detail = detailQuery.data;
    const detailLoading = detailQuery.isLoading;
    const detailError = detailQuery.error ? errorText(detailQuery.error) : '';
    const [inputMode, setInputMode] = useState<'pursue' | 'remember' | 'feedback'>(context.props?.view === 'understanding' ? 'remember' : 'feedback');
    const [input, setInput] = useState(''), [plain, setPlain] = useState(false), [forget, setForget] = useState<Data | null>(null);
    const [settingsDraft, setSettingsDraft] = useState<Data | null>(null), [settingsError, setSettingsError] = useState('');
    const [settingsLoading, setSettingsLoading] = useState(true);
    const [settingsFields, setSettingsFields] = useState<Record<string, Copy>>({});
    const [settingsFeedback, setSettingsFeedback] = useState<Copy | null>(null);
    const settingsGeneration = useRef(0);
    const [endConfirmation, setEndConfirmation] = useState(false);
    const [restoreReviewed,setRestoreReviewed]=useState(false);
    const [applicationsRefresh, setApplicationsRefresh] = useState(0);
    const [rememberOpen, setRememberOpen] = useState(false);
    const [reportOpen, setReportOpen] = useState(reportParams.has('report') || reportParams.has('feedbackPage'));
    const [sourceExpanded,setSourceExpanded] = useState(false);
    const [showDeliveryRecords, setShowDeliveryRecords] = useState(false);
    const [improvementFilter, setImprovementFilter] = useState('all');
    const [taskSearch, setTaskSearch] = useState('');
    const [editingFeedbackTarget, setEditingFeedbackTarget] = useState(false);
    const [feedbackApp, setFeedbackApp] = useState(reportParams.get('feedbackApp')?.slice(0,128)??''), [feedbackPage, setFeedbackPage] = useState(reportParams.get('feedbackPage')?.slice(0,500)??'');
    const [feedbackVersion,setFeedbackVersion] = useState(reportParams.get('feedbackVersion')?.slice(0,64)??'');
    useEffect(() => {
        const nextApp = reportParams.get('feedbackApp')?.slice(0, 128);
        const nextPage = reportParams.get('feedbackPage')?.slice(0, 500);
        const nextVersion = reportParams.get('feedbackVersion')?.slice(0, 64);
        if (reportParams.has('report') || nextPage !== undefined || nextApp !== undefined) {
            setView('overview');
            setInputMode('feedback');
            setSelected(null);
            setRememberOpen(false);
            setEditingFeedbackTarget(false);
            setReportOpen(true);
            if (nextApp !== undefined) setFeedbackApp(nextApp);
            if (nextPage !== undefined) setFeedbackPage(nextPage);
            if (nextVersion !== undefined) setFeedbackVersion(nextVersion);
        }
    }, [route]);
    const [query, setQuery] = useState(''), [projectScope, setProjectScope] = useState(''), [sessionScope, setSessionScope] = useState(''), [contextError, setContextError] = useState(''), [contextLoading, setContextLoading] = useState(false);
    const inputId = useId(), autoSubmitDescriptionId = useId();
    const detailHeading = useRef<HTMLHeadingElement>(null);
    const composerInput = useRef<HTMLTextAreaElement>(null);
    const focusDetail = useRef(false);
    const itemTrigger = useRef<HTMLElement | null>(null);
    const operationsMenu = useRef<HTMLDetailsElement>(null);
    const operationsTrigger = useRef<HTMLElement>(null);
    const [dialogContainer, setDialogContainer] = useState<HTMLDivElement | null>(null);
    const endCancel = useRef<HTMLButtonElement>(null), forgetCancel = useRef<HTMLButtonElement>(null);
    const previousFocus = useRef<HTMLElement | null>(null);
    function askForget(item: Data) {
        previousFocus.current = document.activeElement as HTMLElement;
        setForget(item);
    }
    const pending = useRef<{
        tool: string;
        args: Data;
        success: string;
        done?: (result: Data) => void;
        validate?: (result: Data) => void;
        recovery?: WriteRecovery;
        reconciling?: boolean;
        reconciliationId?: string;
    } | null>(null);
    const [uncertain, setUncertain] = useState(false);
    const [writeError, setWriteError] = useState<{ tool: string; raw: string; recovery: Copy } | null>(null);
    const alive = useRef(true), pageGeneration = useRef(0), writeLock = useRef(false), contextRef = useRef(context), contextGeneration = useRef(0);
    contextRef.current = context;
    useEffect(() => { alive.current = true; return () => { alive.current = false; pageGeneration.current++; }; }, []);
    useEffect(() => { if (context.props?.view)
        setView(context.props.view === 'improvements' ? 'overview' : context.props.view); }, [context.props?.view]);
    const api = (tool: string, args: Data = {}) => callMind(contextRef.current, tool, args);
    function report(e: unknown, event: string) { console.error(JSON.stringify({ component: 'mind-workspace', event, error: { name: e instanceof Error ? e.name : 'UnknownError', message: errorText(e).slice(0, 512) } })); }
    async function load(after?: string) {
        const request = ++pageGeneration.current;
        setError('');
        if (!after) {
            loadedPages.current = 0;
            setAdditionalItems([]);
            setNextCursor(null);
            setLoadingMore(false);
            await overviewQuery.refetch();
            return;
        }
        setLoadingMore(true);
        try {
            const result = await api('overview', { after });
            if (alive.current && request === pageGeneration.current) {
                loadedPages.current++;
                setAdditionalItems(previous => [...previous, ...list(result.items)]);
                setNextCursor(typeof result.next === 'string' ? result.next : '');
            }
        } catch (e) {
            report(e, 'overview-page-failed');
            if (alive.current && request === pageGeneration.current) setError(errorText(e));
        } finally {
            if (alive.current && request === pageGeneration.current) setLoadingMore(false);
        }
    }
    async function refreshLoadedPages() {
        const count = loadedPages.current;
        if (!count) {
            await overviewQuery.refetch();
            return;
        }
        const request = ++pageGeneration.current;
        setLoadingMore(true);
        try {
            const first = await overviewQuery.refetch({ throwOnError: true });
            let cursor = text(first.data?.next);
            const items: Data[] = [];
            let countRead = 0;
            while (cursor && countRead < count && alive.current && request === pageGeneration.current) {
                const result = await api('overview', { after: cursor });
                items.push(...list(result.items));
                cursor = text(result.next);
                countRead++;
            }
            if (alive.current && request === pageGeneration.current) {
                loadedPages.current = countRead;
                setAdditionalItems(items);
                setNextCursor(cursor);
                setError('');
            }
        } catch (e) {
            report(e, 'overview-refresh-failed');
            if (alive.current && request === pageGeneration.current) setError(errorText(e));
        } finally {
            if (alive.current && request === pageGeneration.current) setLoadingMore(false);
        }
    }
    async function loadSettings() {
        const current = ++settingsGeneration.current;
        setSettingsLoading(true);
        setSettingsError('');
        try {
            const result = await api('settings');
            if (alive.current && current === settingsGeneration.current) {
                const value = object(result.settings) ? { ...result.settings, revision: result.revision ?? result.settings.revision } : result;
                setSettings(value);
                setSettingsDraft(value);
                setSettingsFields({});
            }
        }
        catch (e) {
            report(e, 'settings-failed');
            if (alive.current && current === settingsGeneration.current)
                setSettingsError(errorText(e));
        }
        finally {
            if (alive.current && current === settingsGeneration.current)
                setSettingsLoading(false);
        }
    }
    async function loadUnderstanding(search = '') {
        const requestGeneration = ++contextGeneration.current;
        setContextError('');
        setContextLoading(true);
        try {
            const result = await api('context', { query: search, scope: { ...(projectScope.trim() ? { projectId: projectScope.trim() } : {}), ...(sessionScope.trim() ? { sessionId: sessionScope.trim() } : {}) }, limit: 50, maxBytes: 32768 });
            if (alive.current && requestGeneration === contextGeneration.current)
                setUnderstanding(result);
        }
        catch (e) {
            report(e, 'context-failed');
            if (alive.current && requestGeneration === contextGeneration.current)
                setContextError(errorText(e));
        }
        finally {
            if (alive.current && requestGeneration === contextGeneration.current)
                setContextLoading(false);
        }
    }
    const routeItem = reportParams.get('item');
    useEffect(() => {
        if (context.props?.view && context.props.view !== 'overview') return;
        if (routeItem && selected?.id !== routeItem) {
            setView('overview');
            setInput('');
            open({ id: routeItem }, 'pursuit', false);
        } else if (!routeItem && selected?.kind === 'pursuit') {
            setSelected(null);
            setInput('');
        }
    }, [routeItem]);
    useEffect(() => { if (view === 'settings' && !settings)
        void loadSettings(); if (view === 'understanding' && !understanding)
        void loadUnderstanding(); }, [view]);
    function itemRoute(id?: string, replace = false) {
        if (typeof window === 'undefined' || !window.location.pathname.startsWith('/p/mind/')) return;
        const url = new URL(window.location.href);
        for (const key of ['report', 'feedbackPage', 'feedbackApp', 'feedbackVersion']) url.searchParams.delete(key);
        if (id) url.searchParams.set('item', id);
        else url.searchParams.delete('item');
        if (url.href !== window.location.href) context.navigate(`${url.pathname}${url.search}${url.hash}`, replace);
    }
    function closeItem() {
        focusDetail.current = false;
        itemRoute();
        setSelected(null);
        setInput('');
        window.requestAnimationFrame(() => {
            const target = itemTrigger.current;
            const row = Array.from(dialogContainer?.querySelectorAll<HTMLElement>('[data-item-id]') ?? []).find(el => el.dataset.itemId === selected?.id);
            (target?.isConnected ? target : row ?? dialogContainer?.querySelector<HTMLElement>('[aria-current=page]'))?.focus();
        });
    }
    function open(item: Data, kind = 'pursuit', updateRoute = true) {
        if ((uncertain || busy) && updateRoute) return;
        if (updateRoute && kind === 'pursuit') itemRoute(item.id);
        if (updateRoute && selected?.id !== item.id) {
            itemTrigger.current = document.activeElement as HTMLElement;
            setInput('');
            focusDetail.current = true;
        }
        setReportOpen(false);
        if (selected?.id !== item.id) setShowDeliveryRecords(false);
        setSelected({ ...item, kind });
        if (selected?.id === item.id && !updateRoute) void detailQuery.refetch();
    }
    useEffect(() => {
        if (selected && focusDetail.current) {
            focusDetail.current = false;
            detailHeading.current?.focus();
        }
    }, [selected]);
    async function sendPending() {
        if (writeLock.current || !pending.current)
            return;
        const request = pending.current;
        writeLock.current = true;
        setBusy(true);
        setError('');
        setWriteError(null);
        setNotice('');
        setCleanup(null);
        try {
            const result = await api(request.tool, request.args);
            if (!alive.current)
                return;
            request.validate?.(result);
            pending.current = null;
            setUncertain(false);
            if (result.outcome && result.outcome !== 'applied') {
                setNotice('原请求已有回执，但相关内容已清理或压缩。请查看最新结果，不会重新执行。');
            }
            else {
                const receiptValue = result.value ?? result;
                if (['applications', 'delivery'].includes(request.tool)) setNotice(request.success);
                else if (receiptValue.cleanup) setCleanup(receiptValue.cleanup.mind === 'complete' ? '已完成' : '待核对');
                else setNotice(text(result.message, request.success));
                request.done?.(result);
            }
            await load();
        }
        catch (e) {
            report(e, `${request.tool}-failed`);
            if (request.recovery) {
                request.reconciliationId = request.recovery.id;
                request.recovery.onUncertain();
                request.args = request.recovery.args;
                request.validate = request.recovery.validate;
                request.recovery = undefined;
                request.reconciling = true;
                setUncertain(true);
            }
            else if (e instanceof MindCallError && e.definite && !request.reconciling) {
                pending.current = null;
                setUncertain(false);
            }
            else
                setUncertain(true);
            if (alive.current)
                setWriteError({ tool: request.tool, raw: errorText(e), recovery: request.reconciling ? '原提交结果尚未确认，只能查询同一交付的原回执。' : '输入已保留；请核对最新状态。结果不明时只能重试同一请求。' });
        }
        finally {
            writeLock.current = false;
            if (alive.current)
                setBusy(false);
        }
    }
    async function write(tool: string, payload: Data, success: string, done?: (result: Data) => void, exactArgs = false, validate?: (result: Data) => void, recovery?: WriteRecovery) {
        if (writeLock.current) return;
        if (pending.current && !(tool === 'delivery' && pending.current.reconciling && pending.current.reconciliationId && payload.input === JSON.stringify({ operation: 'withdraw', id: pending.current.reconciliationId }))) return;
        if (!exactArgs && typeof overview?.visibilityRevision !== 'number') {
            setError('缺少最新撤回版本，请先刷新核对。');
            return;
        }
        pending.current = { tool, args: exactArgs ? payload : { input: JSON.stringify({ actionKey: crypto.randomUUID(), expectedVisibilityRevision: overview?.visibilityRevision, ...payload }) }, success, done, validate, recovery };
        await sendPending();
    }
    const application = list(overview?.applications).find(a => a.id === feedbackApp);
    const deliverySummaries = list(overview?.deliveries);
    const firstPage = list(overview?.pursuits ?? overview?.items);
    const firstPageIds = new Set(firstPage.map(item => item.id));
    const resultItems = list(overview?.results ?? overview?.completed);
    const mergedPursuits = [...firstPage, ...additionalItems.filter(item => !firstPageIds.has(item.id))];
    const pursuitIds = new Set(mergedPursuits.map(item => item.id));
    const pursuits = [...mergedPursuits, ...resultItems.filter(item => !pursuitIds.has(item.id))]
        .filter(item => typeof item.goal === 'string');
    const openPursuits = pursuits.filter(item => !closed(item));
    const reportedDecisions = list(overview?.decisions ?? overview?.needsDecision ?? overview?.needsYou);
    const decisions = reportedDecisions.length
        ? reportedDecisions.filter(item => !closed(item) && !pursuits.some(p => p.id === item.id && closed(p)))
        : openPursuits.filter(item => userActionableWait(item) || deliverySummaries.some(delivery => delivery.pursuitId === item.id && deliveryDecision(delivery)));
    const decisionIds = new Set(decisions.map(item => item.id));
    const filteredPursuits = pursuits.filter(p => {
        if (taskSearch.trim()) {
            const needle = taskSearch.trim().toLocaleLowerCase();
            const haystack = `${titleFor(t, text(p.goal, text(p.title)))}
${text(p.summary)}
${text(p.waitReason)}
${text(p.nextStep)}`.toLocaleLowerCase();
            if (!haystack.includes(needle)) return false;
        }
        if (improvementFilter === 'all') return p.status !== 'ended' && (taskSearch.trim().length > 0 || !decisionIds.has(p.id));
        if (improvementFilter === 'ended') return p.status === 'ended';
        if (improvementFilter === 'paused') return p.status !== 'ended' && !!p.paused;
        if (improvementFilter === 'done') return complete(p);
        if (improvementFilter === 'ongoing') return !closed(p) && !complete(p) && !p.paused;
        return !p.paused && p.status === improvementFilter;
    });
    const results = [...(resultItems.length ? resultItems : pursuits.filter(complete))]
        .filter(item => !decisions.some(decision => decision.id === item.id))
        .sort((a, b) => resultTime(b) - resultTime(a));
    const ongoing = openPursuits.filter(item => !decisions.some(d => d.id === item.id) && !results.some(r => r.id === item.id));
    const understandings = [...new Map([...list(overview?.understandings ?? overview?.items), ...list(understanding?.understandings)].filter(u => typeof u.value === 'string').map(u => [u.id, u])).values()].filter(u => u.value && u.status !== 'retracted' && (!query.trim() || u.value.toLocaleLowerCase().includes(query.trim().toLocaleLowerCase())) && (!projectScope.trim() || u.scope?.projectId === projectScope.trim()) && (!sessionScope.trim() || u.scope?.sessionId === sessionScope.trim()));
    const sources = list(overview?.sources ?? overview?.coverage?.sources ?? understanding?.checkpoints ?? understanding?.coverage);
    const currentItem = detail ?? selected;
    const evidence = list(detail?.evidence);
    function control(action: string) { if (currentItem)
        void write('control', { id: currentItem.id, kind: selected?.kind ?? 'pursuit', operation: action, expectedRevision: currentItem.revision, ...(action === 'correct' ? selected?.kind === 'pursuit' ? { value: `${text(currentItem.goal)}\n补充要求：${input.trim()}`, completionCriteria: [...(Array.isArray(currentItem.completionCriteria) ? currentItem.completionCriteria : [text(currentItem.goal)]), input.trim()] } : { value: input.trim() } : {}) }, '已提交变更；停止状态以最新核对为准。', () => { if (action === 'correct') {
            setInput('');
            contextGeneration.current++;
            setUnderstanding(null);
            if (selected?.kind === 'understanding') void loadUnderstanding(query);
        } if (selected?.kind === 'pursuit') void open(currentItem, selected.kind, false); else closeItem(); }); }
    function submit() {
        if (!input.trim())
            return;
        if (selected) {
            control('correct');
            return;
        }
        if (inputMode === 'remember') {
            void write('remember', { expectedRevision: 0, kind: 'preference', value: input.trim(), scope: {}, explicitness: 'explicit', supportingRefs: [], opposingRefs: [] }, '已保存这条明确理解，可在“对你的理解”中核对和纠正。', () => { setInput(''); setRememberOpen(false); contextGeneration.current++; setUnderstanding(null); if (view === 'understanding' || view === 'settings') void loadUnderstanding(query); });
            return;
        }
        const description = input.trim();
        const isReport = inputMode === 'feedback';
        const pageValue = feedbackPage.trim();
        const applicationLine = isReport && feedbackApp ? `应用：${application ? `${application.name}（${application.id}）` : feedbackApp}\n版本：${feedbackVersion || application?.activeHash || '未知'}` : '';
        const pageLine = isReport && pageValue ? `反馈页面：${pageValue}` : '';
        const goal = [description, applicationLine, pageLine].filter(Boolean).join('\n');
        void write('pursue', { goal, semanticKey: `owner:${crypto.randomUUID()}`, completionCriteria: isReport ? [`核实并解决用户反馈：${description}`, '提供具体改动和验证结果；提交或启用不等于问题解决'] : [description], scope: {}, expectedRevision: 0, evidenceRefs: [], understandingRefs: [], reason: 'explicit-goal' }, '已提交，后续进展会更新在这件事里。', result => {
            const item = result.value ?? result;
            setInput('');
            setFeedbackApp('');
            setFeedbackPage('');
            setFeedbackVersion('');
            if (typeof item.id === 'string') {
                itemRoute(item.id, true);
                focusDetail.current = true;
                open(item, 'pursuit', false);
            }
        });
    }
    const settingsPatch = Object.fromEntries(Object.entries(settingsDraft ?? {}).filter(([key, value]) => editableSettings.includes(key) && settings?.[key] !== value));
    const settingsDirty = Object.keys(settingsPatch).length > 0;
    useUnsavedChanges(view === 'settings' && settingsDirty);
    const confirm = useConfirmation();
    useModuleEvent('mind.updated', () => refreshOverview(true));
    function refresh() { refreshOverview(false); }
    function refreshOverview(preservePages: boolean) {
        setApplicationsRefresh(value => value + 1);
        setWriteError(previous => previous && !uncertain ? null : previous);
        if (preservePages) void refreshLoadedPages();
        else void load();
        if (view === 'understanding' || view === 'settings') void loadUnderstanding(query);
        if (view === 'settings' && !settingsDirty) void loadSettings();
        if (selected) void open(selected, selected.kind, false);
    }
    function rows(items: Data[], tone?: 'decision' | 'result') {
        if (tone === 'decision') {
            return <div className="mind-item-list">{items.map(item => {
                const delivery = deliverySummaries.find(d => d.pursuitId === item.id && deliveryDecision(d));
                const status = delivery ? deliveryLabel(t, delivery as DeliverySummary) : taskStatus(t, item);
                const next = rowDescription(item, tone);
                const title = titleFor(t, text(item.goal, text(item.title)));
                const canDecideRow = !busy && !uncertain && typeof overview?.visibilityRevision === 'number' && typeof item.revision === 'number';
                const canStartRow = item.paused && !item.currentActor && !delivery && item.waitReason !== '等待批准此次应用读取。';
                return <DecisionCard key={item.id} source={status}
                    title={<Button data-item-id={item.id} className="mind-title-button" variant="ghost" onClick={() => open(item)}>{title}<ChevronRight aria-hidden="true"/></Button>}
                    description={next && message(resultExcerpt(next))}
                    actions={<>
                        {canStartRow && <>
                            <Button size="sm" variant="primary" disabled={!canDecideRow} onClick={() => void write('control', { id: item.id, kind: 'pursuit', operation: 'resume', expectedRevision: item.revision }, '已开始跟进这件事。')}>{t('开始跟进')}</Button>
                            <Button size="sm" variant="ghost" disabled={!canDecideRow} onClick={() => void write('control', { id: item.id, kind: 'pursuit', operation: 'end', expectedRevision: item.revision }, '已结束这件事。')}>{t('不跟进')}</Button>
                        </>}
                        <Button size="sm" variant="outline" onClick={() => open(item)}>{t(delivery ? (delivery.status === 'submit-unknown' ? '核对原提交' : '审阅候选') : item.waitReason === '等待批准此次应用读取。' ? '查看审批' : '查看与处理')}</Button>
                    </>}/>;
            })}</div>;
        }
        return <ul className="ui-item-list mind-item-list">{items.map(item => {
            const delivery = deliverySummaries.find(d => d.pursuitId === item.id && deliveryDecision(d));
            const status = delivery ? deliveryLabel(t, delivery as DeliverySummary) : taskStatus(t, item);
            const next = rowDescription(item, tone);
            const title = titleFor(t, text(item.goal, text(item.title)));
            const timestamp = complete(item) || tone === 'result' ? item.verification?.at ?? item.updatedAt : item.nextCheckAt ?? item.updatedAt;
            const badgeVariant = ['failed', 'blocked', 'invalidated'].includes(item.status) ? 'danger'
                : userActionableWait(item) ? 'warning' : tone === 'result' || complete(item) ? 'success' : item.paused || closed(item) ? 'neutral' : 'info';
            return <li key={item.id}>
                <ItemRow
                    title={<span data-item-id={item.id} className="mind-title-button">{title}</span>}
                    badge={<Badge variant={badgeVariant}>{status}</Badge>}
                    subtitle={next ? message(resultExcerpt(next)) : undefined}
                    meta={timestamp ? <Time value={timestamp}/> : undefined}
                    onClick={() => void open(item)}
                />
            </li>;
        })}</ul>;
    }
    function resultTime(item: Data) {
        return Date.parse(text(item.verification?.at, text(item.updatedAt))) || 0;
    }
    function rowDescription(item: Data, tone?: 'decision' | 'result') {
        const summary = text(item.summary, text(item.result, text(item.currentResult)));
        if (tone === 'result') return summary || text(item.verification?.method);
        return text(item.waitReason) || text(item.nextStep) || summary;
    }
    function updateSettingsBatch(patch: Record<string, string | number | boolean>) {
        setSettingsDraft(previous => {
            if (!previous) return previous;
            const next: Data = { ...previous, ...patch };
            if (patch.followUpEnabled === true && typeof next.followUpHours !== 'number') next.followUpHours = 24;
            return next;
        });
        setSettingsFeedback(null);
        setSettingsFields(previous => {
            const next = { ...previous };
            for (const name of Object.keys(patch)) delete next[name];
            return next;
        });
    }
    function updateSetting(name: string, value: string | number | boolean) {
        updateSettingsBatch({ [name]: value });
    }
    function settingField(name: string, title: Copy, type: 'number' | 'text' | 'time' = 'number') {
        const issue = settingsFields[name], issueId = `${inputId}-${name}-error`;
        return <label className="mind-field">{t(title)}
            <Input type={type} min={type === 'number' ? 0 : undefined} step={type === 'number' ? 1 : undefined}
                value={settingsDraft?.[name] ?? ''} aria-invalid={issue ? true : undefined} aria-describedby={issue ? issueId : undefined}
                onChange={e => updateSetting(name, type === 'number' && e.target.value !== '' ? Number(e.target.value) : e.target.value)}/>
            {issue && <span id={issueId} className="mind-field-error" role="alert">{t(issue)}</span>}
        </label>;
    }
    function saveSettings() {
        if (!settingsDraft || settingsLoading) return;
        if (!settingsDirty) { setSettingsFeedback('设置没有变化。'); return; }
        const issues: Record<string, Copy> = {};
        for (const [name, value] of Object.entries(settingsPatch)) {
            if (name === 'timezone') {
                try { new Intl.DateTimeFormat('en', { timeZone: value }); }
                catch (error) { report(error, 'settings-timezone-invalid'); issues[name] = '请输入有效时区，例如 Asia/Shanghai。'; }
            }
            if (['quietStart', 'quietEnd'].includes(name) && !/^([01]\d|2[0-3]):[0-5]\d$/.test(value)) issues[name] = '请输入有效时间。';
            if (name === 'mainModel' || name === 'mainProviderId') {
                if (value.length > (name === 'mainModel' ? 500 : 64) || /[\u0000-\u001f\u007f]/.test(value)) issues[name] = '请缩短内容并去除控制字符。';
            }
            if (name === 'followUpHours' && (!Number.isInteger(value) || value < 1 || value > 168)) issues[name] = '请输入 1 到 168 小时。';
            if (name.startsWith('daily') && (!Number.isInteger(value) || value < 0)) issues[name] = '请输入大于或等于 0 的整数。';
        }
        setSettingsFields(issues);
        if (Object.keys(issues).length) return;
        setSettingsFeedback(null);
        void write('settings', { patch: JSON.stringify(settingsPatch), revision: settingsDraft.revision }, '设置已保存。', result => {
            setSettingsFeedback('设置已保存。');
            const saved = result.value ?? result.settings;
            if (object(saved) && typeof saved.revision === 'number') {
                setSettings(saved);
                setSettingsDraft(saved);
            }
            void loadSettings();
        }, true);
    }
    const goal = text(currentItem?.goal);
    const origin = goal.match(/^反馈页面：([^\r\n]+)/m)?.[1] ?? goal.match(/^反馈对应版本：[^\r\n]*?；页面：([^\r\n]+)/m)?.[1];
    const originHref = origin && /^\/(?![/\\])/.test(origin) && !/[\\\t]/.test(origin) ? origin : undefined;
    const conversationId = text(detail?.conversationId, text(currentItem?.conversationId));
    const related = [...new Set(evidence.map(e => text(e.origin?.pursuitId)).filter(id => id && id !== currentItem?.id))]
        .map(id => pursuits.find(item => item.id === id)).filter(object);
    const showComposer = !!selected || reportOpen || rememberOpen;
    const standaloneSettings = context.props?.view === 'settings';
    const settingsHref = context.props?.moduleId ? `/apps/${encodeURIComponent(context.props.moduleId)}?tab=settings` : undefined;
    async function changeView(next: MindProps['view']) {
        if (busy || uncertain) return false;
        if (view === 'settings' && next !== 'settings' && settingsDirty && !await confirm({ title: t('离开此页会丢失尚未保存的设置。继续？'), cancel: t('取消') })) return false;
        closeItem();
        setReportOpen(false);
        setRememberOpen(false);
        setView(next);
        setInputMode(next === 'understanding' ? 'remember' : 'feedback');
        return true;
    }
    const composerDisabled = busy || uncertain || loading || typeof overview?.visibilityRevision !== 'number' || !input.trim() || (!!selected && (!detail || detailQuery.isFetching));
    const hasFeedbackContext = !selected && inputMode === 'feedback' && !!(feedbackApp || feedbackPage.trim());
    useEffect(() => { if (!reportOpen) setEditingFeedbackTarget(false); }, [reportOpen]);
    const composer = showComposer && <div className="mind-composer">
        <Composer disabled={composerDisabled} onSubmit={submit} actions={<>
            {busy && <span role="status">{t('正在提交…')}</span>}
            <Button type="button" variant="primary" disabled={composerDisabled} onClick={submit}>{selected ? t('补充这件事') : inputMode === 'remember' ? t('保存理解') : t('提交报告')}</Button>
        </>}>
            <label htmlFor={inputId}>{selected ? t('补充要求') : inputMode === 'remember' ? t('希望 Mind 记住什么？') : t('哪里不好用，或者希望 Chrona 改进什么？')}</label>
        {!selected && view === 'overview' && <Select label={t('补充用途')} value={inputMode} onChange={value => setInputMode(value === 'pursue' ? 'pursue' : 'feedback')}
                options={[{ value: 'feedback', label: t('反馈应用问题') }, { value: 'pursue', label: t('交代改进或持续目标') }]}/>}
            {!selected && inputMode === 'feedback' && (hasFeedbackContext && !editingFeedbackTarget ? <div className="mind-feedback-context">
                <p className="mind-muted">{t('反馈对象：{0}', [application?.name ?? feedbackApp, feedbackPage.trim()].filter(Boolean).join(' · '))}</p>
                <div className="mind-actions">
                    <Button type="button" size="sm" variant="ghost" disabled={busy || uncertain} onClick={() => setEditingFeedbackTarget(true)}>{t('更换对象')}</Button>
                    <Button type="button" size="sm" variant="ghost" disabled={busy || uncertain} onClick={() => { setFeedbackApp(''); setFeedbackPage(''); setFeedbackVersion(''); }}>{t('改为整体体验')}</Button>
                </div>
            </div> : <>
                <Select label={t('涉及应用')} value={feedbackApp} onChange={value => { setFeedbackApp(value); setFeedbackVersion(''); }}
                    options={[{ value: '', label: t('整体体验或新能力') }, ...list(overview?.applications).map(a => ({ value: a.id, label: a.name }))]}/>
                <Input aria-label={t('问题所在页面')} placeholder={t('页面或操作（可选）')} value={feedbackPage} onChange={e => setFeedbackPage(e.target.value)}/>
            </>)}
            <Textarea id={inputId} ref={composerInput} rows={2} value={input} disabled={busy || uncertain} onChange={e => setInput(e.target.value)}
                placeholder={selected ? t('补充复现步骤或验收要求…') : inputMode === 'remember' ? t('输入偏好、目标或约定…') : t('描述遇到的问题和期望结果…')}/>
        </Composer>
    </div>;
    const retryLabel = pending.current?.reconciling ? '查询原提交回执' : '重试原请求';
    const writeRecovery = <>
        {writeError && <div role="alert" className="mind-alert">
            <p>{message(writeError.raw)}</p><p>{t(writeError.recovery)}</p>
            {writeError.tool !== 'settings' && <Button variant="outline" disabled={loading} onClick={refresh}>{t('刷新核对')}</Button>}
        </div>}
        {uncertain && <div className="mind-alert" role="status">
            <p>{t(pending.current?.reconciling ? '原提交的结果尚不确定。请查询同一交付的原回执后再继续修改。' : '上一请求的结果尚不确定。核对或重试原请求后才能继续修改。')}</p>
            <Button variant="outline" disabled={busy} onClick={() => void sendPending()}>{t(retryLabel)}</Button>
        </div>}
    </>;
    const renderedNotice = cleanup ? t('Mind 内清理：{0}；外部内容：未请求清理；原执行：仍需核对停止。', t(cleanup)) : message(notice);
    const deliveryPanel = (pursuitId?: string, decisionsOnly = false) => !overviewQuery.isPending && <Deliveries key={pursuitId} context={context} busy={busy} uncertain={uncertain}
        write={write} refresh={applicationsRefresh} pursuits={pursuits} pursuitId={pursuitId} decisionsOnly={decisionsOnly}
        reconcilingId={pending.current?.reconciling ? pending.current.reconciliationId : undefined}/>;
    const canChangeItem = !busy && !uncertain && !detailQuery.isFetching && typeof currentItem?.revision === 'number';
    const hasDeliveryDecision = selected?.kind === 'pursuit' && deliverySummaries.some(d => d.pursuitId === selected.id && deliveryDecision(d));
    function feedback(value: 'useful' | 'not-useful' | 'restart', success: Copy) {
        if (!selected || !currentItem) return;
        void write('feedback', { targetId: currentItem.id, targetKind: selected.kind, scope: currentItem.scope ?? {}, value, expectedRevision: currentItem.revision },
            success, () => void open(currentItem, selected.kind, false));
    }
    function runItemOperation(operation: 'pause' | 'resume' | 'end') {
        if (operationsMenu.current) operationsMenu.current.open = false;
        operationsTrigger.current?.focus();
        if (operation === 'end') setEndConfirmation(true);
        else control(operation);
    }
    const openReport = async () => {
        if (!await changeView('overview')) return;
        setReportOpen(true);
        window.requestAnimationFrame(() => document.getElementById(inputId)?.focus());
    };
    const activeTab = view === 'understanding' ? 'understanding' : 'overview';
    const taskCount = openPursuits.length || pursuits.length;
    const memoryCount = understandings.length;
    const headerDescription = view === 'settings'
        ? t('调整 Mind 的运行模式、后台推进与通知偏好。')
        : view === 'understanding'
            ? t('查看、添加或删除 Mind 从对话中记住的习惯、偏好与项目背景。')
            : t('查看需要你拍板的决定、持续跟进的事项与核验结果。');
    const body = <PageShell width={selected?.kind === 'pursuit' ? 'full' : 'standard'}>
    {!selected && (!standaloneSettings || !!context.props?.title) && <PageHeader
        level={1}
        title={context.props?.title ?? 'Mind'}
        description={headerDescription}
        actions={!standaloneSettings ? <>
            <Button size="sm" variant="ghost" disabled={loading || busy} onClick={refresh}>{t('刷新')}</Button>
            {view === 'settings'
                ? <Button size="sm" variant="outline" onClick={() => void changeView('overview')}>{t('返回跟进事项')}</Button>
                : settingsHref
                    ? <Button size="sm" variant="ghost" nativeButton={false} render={<a href={settingsHref}/>}><Settings2 size={15} aria-hidden="true"/>{t('设置')}</Button>
                    : <Button size="sm" variant="ghost" onClick={() => void changeView('settings')}><Settings2 size={15} aria-hidden="true"/>{t('设置')}</Button>}
            <Button size="sm" variant={decisions.length ? 'outline' : 'primary'} onClick={() => void openReport()}>{t('报告问题')}</Button>
        </> : undefined}
        tabs={!standaloneSettings && view !== 'settings' ? <Tabs
            label={t('Mind 页面')}
            value={activeTab}
            onChange={next => { void changeView(next as MindProps['view']); }}
            items={[
                { value: 'overview', label: taskCount ? `${t('跟进事项')} (${taskCount})` : t('跟进事项') },
                { value: 'understanding', label: memoryCount ? `${t('我的偏好与记忆')} (${memoryCount})` : t('我的偏好与记忆') },
            ]}
        /> : undefined}
    />}
    {selected && <h1 className="sr-only">{context.props?.title ?? 'Mind'}</h1>}
    <div className="mind-content">
        {overview?.recovery?.blocked && <section role="alert" className="mind-alert">
            <h2>{t('恢复数据需要你核对')}</h2>
            <p>{t('Mind 已暂停学习与后台行动。这份备份可能包含你后来要求忘记的内容。请先核对，再重新授权。')}</p>
            <label className="mind-toggle"><input type="checkbox" checked={restoreReviewed} onChange={e => setRestoreReviewed(e.target.checked)}/>{t('我已核对这份恢复的数据，允许 Mind 重新使用其中保留的内容')}</label>
            <Button variant="outline" disabled={!restoreReviewed || busy || uncertain || !overview.recovery.restoreId} onClick={() => void write('recovery',
                { restoreId: overview.recovery.restoreId, decision: 'authorize-restored-memory' }, '已重新授权这份恢复的数据。', () => setRestoreReviewed(false))}>{t('重新授权并恢复工作')}</Button>
        </section>}
        {(error || overviewQuery.error) && <div role="alert" className="mind-alert"><p>{message(error || errorText(overviewQuery.error))}</p><Button variant="outline" disabled={loading} onClick={refresh}>{t('刷新核对')}</Button></div>}
        {!selected && view !== 'settings' && !reportOpen && !rememberOpen && writeRecovery}
        {overview?.degraded && <p className="mind-blocker">{message(text(overview.degraded))}</p>}
        {renderedNotice && view !== 'settings' && <p className="mind-notice" role="status">{renderedNotice}</p>}
        {loading && !selected && view !== 'settings' && <p role="status" className="mind-loading">{t('正在读取 Mind 的最新进展…')}</p>}
        {!selected && (view === 'overview' || view === 'improvements') && <OverviewAndPursuits {...{ decisions, ongoing, results,
            pursuits, filteredPursuits, overview, loading, improvementFilter, setImprovementFilter, taskSearch, setTaskSearch, rows }}
            deliveryCount={deliverySummaries.length} showDeliveries={context.props?.view === 'improvements'} onReport={() => void openReport()}
            next={nextCursor ?? overview?.next} loadMore={() => void load(nextCursor ?? overview?.next)} deliveries={deliveryPanel()}/>}
        {view === 'understanding' && !selected && <MemoryView rememberOpen={rememberOpen} onRemember={() => setRememberOpen(true)}
            search={() => void loadUnderstanding(query)} {...{ query, setQuery, projectScope, setProjectScope, sessionScope, setSessionScope,
                contextLoading, contextError, understanding, understandings, askForget }} open={item => open(item, 'understanding')}/>}
        {view === 'settings' && <MindSettingsView {...{ context, standaloneSettings, loading, busy, uncertain, refresh, overview, settings,
            settingsDraft, settingsError, settingsLoading, settingsFeedback, setSettingsFeedback, saveSettings, loadSettings,
            autoSubmitDescriptionId, updateSetting, updateSettingsBatch, settingField, writeRecovery, renderedNotice, notice, sourceExpanded, setSourceExpanded,
            write, applicationsRefresh, sources, contextLoading, contextError, loadUnderstanding }}
            settingsDirty={settingsDirty}
            pendingTool={pending.current?.tool} errorTool={writeError?.tool} clearWriteError={() => setWriteError(null)}/>}
        {selected && <PursuitDetail {...{ selected, detail, detailLoading, detailError, busy, uncertain, hasDeliveryDecision,
            evidence, related, conversationId, originHref, plain, setPlain, runItemOperation, showDeliveryRecords, setShowDeliveryRecords,
            deliveryPanel, writeRecovery, composer, closeItem, open, askForget, feedback }} currentItem={currentItem ?? selected}
            headingRef={detailHeading} operationsRef={operationsMenu} operationTriggerRef={operationsTrigger}
            retry={() => void detailQuery.refetch()} focusComposer={() => composerInput.current?.focus()}/>}
    </div>
    </PageShell>;
    const sidebarItems = filteredPursuits.length ? filteredPursuits : pursuits.filter(p => p.status !== 'ended');
    return <div className="mind-workspace" ref={setDialogContainer}>
        {selected?.kind === 'pursuit' ? <SplitWorkspace sidebarLabel={t('跟进事项')} mainLabel={t('事项详情')} mobileSidebarOpen={false}
            breadcrumb={`${t('跟进事项')} / ${titleFor(t, text(currentItem?.goal, text(selected.title)))}`}
            sidebar={<ScrollArea label={t('跟进事项')}>
                {sidebarItems.map(item => {
                    const status = taskStatus(t, item);
                    return <ActionOption key={item.id} compact selected={item.id === selected.id}
                        label={titleFor(t, text(item.goal, text(item.title)))}
                        description={status}
                        onClick={() => void open(item)}/>;
                })}
            </ScrollArea>}>{body}</SplitWorkspace> : body}
        <Sheet open={reportOpen && !selected || rememberOpen && !selected} title={t(reportOpen ? '报告问题' : '添加偏好')}
            closeLabel={uncertain ? undefined : t('取消')} container={dialogContainer} onClose={() => {
                if (busy || uncertain) return;
                setReportOpen(false); setRememberOpen(false); itemRoute(undefined, true);
            }}>
            <div className="mind-sheet-body">
                {composer}
                {writeRecovery}
            </div>
        </Sheet>
    <AlertDialog open={endConfirmation} title={t('结束这件事？')} message={t('Mind 将停止继续推进这件事。正在执行的动作仍须核对停止。')}
        onClose={() => setEndConfirmation(false)} initialFocus={endCancel} container={dialogContainer}>
        <div className="mind-actions">
            <Button ref={endCancel} onClick={() => setEndConfirmation(false)}>{t('取消')}</Button>
            <Button variant="danger" disabled={!canChangeItem} onClick={() => { setEndConfirmation(false); control('end'); }}>{t('确认结束')}</Button>
        </div>
    </AlertDialog>
    <AlertDialog open={!!forget} title={t('忘记这部分内容？')}
        message={t('将清理 Mind 内的相关内容、派生理解与未来行动。其他独立依据仍支持的理解可能保留。')}
        onClose={() => { if (!writeLock.current) setForget(null); }} initialFocus={forgetCancel} container={dialogContainer}>
        {forget && <>
            <p>{text(forget.value, text(forget.goal, text(forget.title)))}</p>
            <p>{t('不会自动删除原始 Chat 对话、Provider 历史或已发送的外部消息。正在执行的动作仍须核对停止。')}</p>
            {busy && <p role="status">{t('正在提交…')}</p>}
            {error && <p role="alert">{message(error)}</p>}
            <div className="mind-actions">
                {uncertain && pending.current?.tool === 'forget' && <Button variant="outline" disabled={busy} onClick={() => void sendPending()}>{t('核对并重试遗忘')}</Button>}
                <Button ref={forgetCancel} disabled={busy} onClick={() => { setForget(null); requestAnimationFrame(() => previousFocus.current?.focus()); }}>{t('取消')}</Button>
                <Button variant="danger" disabled={busy || uncertain} onClick={() => void write('forget',
                    { target: { kind: forget.kind, id: forget.id } }, '已提交遗忘；具体清理与停止范围以服务回执为准。', () => {
                        contextGeneration.current++; pageGeneration.current++;
                        setUnderstanding(null); setContextLoading(false); setForget(null); setSelected(null);
                        if (view === 'understanding' || view === 'settings') void loadUnderstanding(query);
                    })}>{t('确认忘记')}</Button>
            </div>
        </>}
    </AlertDialog>
  </div>;
}
