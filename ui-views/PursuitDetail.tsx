import type { ReactNode, RefObject } from 'react';
import { ArrowLeft, Ellipsis } from 'lucide-react';
import { Badge, Button, PageGrid, SectionPanel, StatusBanner } from '@chrona/web-ui';
import { useMindLocale, type Copy } from '../workspace-locale';
import { Artifact, Evidence, ResultText, longResult, resultExcerpt } from './Results';
import { closed, complete, list, object, taskStatus, TaskTechnical, text, titleFor, userActionableWait, userWait, type Data } from './shared';

type Props = {
    selected: Data; detail?: Data; currentItem: Data; detailLoading: boolean; detailError: string;
    busy: boolean; uncertain: boolean; hasDeliveryDecision: boolean; evidence: Data[]; related: Data[];
    conversationId: string; originHref?: string; plain: boolean; setPlain: (value: boolean) => void;
    headingRef: RefObject<HTMLHeadingElement | null>; operationsRef: RefObject<HTMLDetailsElement | null>;
    operationTriggerRef: RefObject<HTMLElement | null>; runItemOperation: (action: 'pause' | 'resume' | 'end') => void;
    showDeliveryRecords: boolean; setShowDeliveryRecords: (value: boolean) => void;
    deliveryPanel: (pursuitId: string, decisionsOnly?: boolean) => ReactNode;
    writeRecovery: ReactNode; composer: ReactNode; closeItem: () => void; retry: () => void; focusComposer: () => void;
    open: (item: Data) => void; askForget: (item: Data) => void;
    feedback: (value: 'useful' | 'not-useful' | 'restart', notice: Copy) => void;
};
export function PursuitDetail({ selected, detail, currentItem, detailLoading, detailError, busy, uncertain,
    hasDeliveryDecision, evidence, related, conversationId, originHref, plain, setPlain, headingRef, operationsRef,
    operationTriggerRef, runItemOperation, showDeliveryRecords, setShowDeliveryRecords, deliveryPanel, writeRecovery,
    composer, closeItem, retry, focusComposer, open, askForget, feedback }: Props) {
    const { t, message } = useMindLocale();
    const goal = text(currentItem.goal);
    const isPursuit = selected.kind === 'pursuit';
    const canChangeItem = !busy && !uncertain && !detailLoading && typeof currentItem.revision === 'number';
    const canManageItem = isPursuit && !!detail && !closed(currentItem);
    const readApproval = list(detail?.readApprovals).at(-1);
    const hasPendingApproval = readApproval?.status === 'unknown' && readApproval.reason === 'awaiting-read-approval' &&
        currentItem.status === 'active' && !currentItem.paused && currentItem.revision <= readApproval.revision + 1;
    const artifacts = list(detail?.artifacts);
    const summary = text(detail?.summary, text(currentItem.summary, text(currentItem.verification?.method)));
    const needsDecision = userActionableWait(currentItem) || hasPendingApproval || hasDeliveryDecision;
    const canDecideFollowUp = isPursuit && currentItem.paused && !currentItem.currentActor && userActionableWait(currentItem);
    const criteria: string[] = Array.isArray(currentItem.completionCriteria) ? currentItem.completionCriteria : [];
    const fullSummary = longResult(summary);
    const fullCriteria = needsDecision && longResult(criteria.join(`
`));
    const resultGroups = artifacts.map((a, i) => <Artifact key={a.id ?? a.ref ?? i} artifact={a} goal={goal} plain={plain}/>);
    const artifactPreview = text(artifacts[0]?.body, text(artifacts[0]?.content?.text, text(artifacts[0]?.text)));
    const fullArtifacts = needsDecision && (artifacts.length > 1 || longResult(artifactPreview));
    const statusLabel = hasPendingApproval ? t('等待审批') : taskStatus(t, currentItem);
    const badgeTone = ['failed', 'blocked', 'invalidated'].includes(currentItem.status) ? 'danger'
        : needsDecision ? 'warning' : complete(currentItem) ? 'success' : currentItem.paused || closed(currentItem) ? 'neutral' : 'info';

    return <section className="mind-detail" aria-label={t('事项详情')}>
        <div className="mind-detail-heading">
            <div className="mind-detail-tools">
                <Button size="sm" variant="ghost" className="mind-back" disabled={busy || uncertain} onClick={closeItem}><ArrowLeft size={15} aria-hidden="true"/>{t('返回列表')}</Button>
                {canManageItem && <details className="mind-operations" ref={operationsRef} onKeyDown={e => {
                    if (e.key === 'Escape' && e.currentTarget.open) { e.stopPropagation(); e.currentTarget.open = false; operationTriggerRef.current?.focus(); }
                }}>
                    <summary ref={operationTriggerRef}><Ellipsis size={15} aria-hidden="true"/>{t('事项操作')}</summary>
                    <div className="mind-operation-actions">
                        <Button size="sm" variant="ghost" disabled={!canChangeItem} onClick={() => runItemOperation(currentItem.paused ? 'resume' : 'pause')}>{t(currentItem.paused ? '恢复推进' : '暂停推进')}</Button>
                        <Button size="sm" variant="ghost" disabled={!canChangeItem} onClick={() => runItemOperation('end')}>{t('结束这件事')}</Button>
                    </div>
                </details>}
            </div>
            <div className="mind-detail-title-row">
                <h2 ref={headingRef} tabIndex={-1}>{isPursuit ? titleFor(t, goal || text(selected.title)) : text(currentItem?.value)}</h2>
                <Badge variant={badgeTone}>{statusLabel}</Badge>
            </div>
            {selected.kind === 'understanding' && !detail && <Button size="sm" variant="outline" disabled={busy || uncertain} onClick={() => askForget({ ...selected, kind: 'understanding' })}>{t('忘记这条理解')}</Button>}
        </div>

        {detailLoading && <StatusBanner title={t('正在读取成果与依据…')}/>}
        {detailError && <div role="alert" className="mind-alert"><p>{message(detailError)}</p><Button size="sm" variant="outline" onClick={() => retry()}>{t('重试读取详情')}</Button></div>}

        {detail && currentItem && <>
            <div className="mind-detail-state">
                <span className="mind-tag" data-tone={needsDecision ? 'wait' : complete(currentItem) ? 'result' : undefined}>{statusLabel}</span>
                {hasPendingApproval && <span>{t('等待批准此次应用读取。')}</span>}
                {!hasPendingApproval && currentItem.nextStep && <span>{t('下一步：{0}', message(text(currentItem.nextStep)))}</span>}
                {!hasPendingApproval && currentItem.waitReason && <span className="mind-blocker">{message(text(currentItem.waitReason))}</span>}
                {currentItem.currentActor?.stopRequested && <span className="mind-blocker">{t('已请求停止，原执行尚待核对；仍可能产生外部效果。')}</span>}
            </div>

            <PageGrid>
                {isPursuit ? <SectionPanel
                    title={t('进展与结果')}
                    action={(summary || artifacts.length > 0) ? <label className="mind-toggle"><input type="checkbox" checked={plain} onChange={e => setPlain(e.target.checked)}/>{t('纯文本')}</label> : undefined}
                >
                    <div className="mind-detail-result">
                        {summary && (fullSummary ? <>
                            <ResultText value={resultExcerpt(summary)} plain={plain}/>
                            <details className="mind-result-expand"><summary>{t('展开完整结果')}</summary><ResultText value={summary} plain={plain}/></details>
                        </> : <ResultText value={summary} plain={plain}/>)}
                        {!summary && !artifacts.length && <p className="mind-muted">{t('暂无可查看的成果。')}</p>}
                        {!summary && fullArtifacts && artifactPreview && <p>{resultExcerpt(artifactPreview)}</p>}
                        {fullArtifacts ? <details className="mind-result-expand"><summary>{t('展开成果文档')}</summary>{resultGroups}</details> : resultGroups}
                        {criteria.length > 0 && <div className="mind-criteria">
                            {fullCriteria ? <details className="mind-result-expand"><summary>{t('怎样算改好')}</summary><ul>{criteria.map((criterion, i) => <li key={i}>{criterion}</li>)}</ul></details>
                                : <><h4>{t('怎样算改好')}</h4><ul>{criteria.map((criterion, i) => <li key={i}>{criterion}</li>)}</ul></>}
                        </div>}
                    </div>
                </SectionPanel> : <SectionPanel title={t('偏好与记忆内容')}>
                    <p>{text(currentItem.value)}</p>
                </SectionPanel>}

                <div className="mind-detail-actions">
                    <SectionPanel title={t(needsDecision ? '当前决定' : '反馈')} tone={needsDecision ? 'warning' : 'default'}>
                        <div className="mind-decisions">
                            {writeRecovery}
                            {hasPendingApproval && <Button size="sm" variant="primary" nativeButton={false} render={<a href="/"/>}>{t('打开审批')}</Button>}
                            {hasDeliveryDecision && deliveryPanel(selected.id, true)}
                            {canDecideFollowUp && <div className="mind-actions">
                                <Button size="sm" variant="primary" disabled={!canChangeItem} onClick={() => runItemOperation('resume')}>{t('开始跟进')}</Button>
                                <Button size="sm" variant="outline" disabled={!canChangeItem} onClick={() => runItemOperation('end')}>{t('不跟进')}</Button>
                            </div>}
                            {userWait(currentItem) && !hasPendingApproval && !hasDeliveryDecision && <Button size="sm" variant="primary" disabled={!canChangeItem} onClick={() => focusComposer()}>{t('补充要求')}</Button>}
                            <div className="mind-actions">
                                {isPursuit && ['completed', 'done'].includes(currentItem.status) && <Button size="sm" variant="outline" disabled={!canChangeItem} onClick={() => feedback('restart', '已重新打开原改进，继续核对未解决的问题。')}>{t('仍未解决，继续改进')}</Button>}
                                <Button size="sm" variant="outline" disabled={!canChangeItem} onClick={() => feedback('useful', '谢谢，已记录这条明确反馈。')}>{t('有帮助')}</Button>
                                <Button size="sm" variant="outline" disabled={!canChangeItem} onClick={() => feedback('not-useful', '已记录，将用于调整后续跟进。')}>{t('没有帮助')}</Button>
                                {selected.kind === 'understanding' && <Button size="sm" variant="outline" disabled={busy || uncertain} onClick={() => askForget({ ...currentItem, kind: 'understanding' })}>{t('忘记这条理解')}</Button>}
                            </div>
                        </div>
                    </SectionPanel>
                    {composer}
                </div>
            </PageGrid>

            <details className="mind-detail-records" open={selected.kind === 'understanding' ? true : undefined}>
                <summary>{t('依据和处理记录')}</summary>
                <SectionPanel title={t('依据和处理记录')}>
                    <Evidence items={evidence} disabled={busy || uncertain} onForget={item => askForget({ ...item, kind: 'evidence' })}/>
                    {Array.isArray(detail.unknowns) && detail.unknowns.map((unknown: unknown, i: number) => <p key={i}>{text(unknown, object(unknown) ? text(unknown.message) : '')}</p>)}
                    {isPursuit && list(detail.readApprovals).length > 0 && <details>
                        <summary>{t('学习来源与应用读取范围')}</summary>
                        {list(detail.readApprovals).map((approval, index) => <dl key={approval.id ?? index}>
                            {approval.moduleId && <><dt>{t('应用 ID')}</dt><dd>{approval.moduleId}</dd></>}
                            {approval.tool && <><dt>{t('工具')}</dt><dd>{approval.tool}</dd></>}
                            <dt>{t('读取范围说明')}</dt><dd>{message(text(approval.description, text(approval.reason)))}</dd>
                        </dl>)}
                    </details>}
                    {isPursuit && <TaskTechnical item={currentItem}/>}
                    {isPursuit && <details className="mind-delivery-records" onToggle={e => setShowDeliveryRecords(e.currentTarget.open)}><summary>{t('代码改动提案')}</summary>{showDeliveryRecords && deliveryPanel(selected.id)}</details>}
                </SectionPanel>
            </details>
            {(originHref || conversationId || related.length > 0) && <nav className="mind-related" aria-label={t('相关事项')}>
                {conversationId && <a href={`/p/chat/main?conversation=${encodeURIComponent(conversationId)}`}>{t('返回原对话')}</a>}
                {originHref && <a href={originHref}>{t('返回问题发生的页面')}</a>}
                {related.map(item => <Button size="sm" key={item.id} variant="ghost" onClick={() => open(item)}>{titleFor(t, item.goal)}</Button>)}
            </nav>}
        </>}
    </section>;
}
