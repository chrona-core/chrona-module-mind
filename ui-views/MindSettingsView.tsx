import type { ReactNode } from 'react';
import { ArrowLeft } from 'lucide-react';
import { Badge, Button, FieldGroup, SectionPanel, Select, SettingRow, StickyFormBar } from '@chrona/web-ui';
import { useMindLocale, type Copy } from '../workspace-locale';
import { Applications } from './Applications';
import { activeRunMode, Empty, label, runModePresets, text, type ApplicationWrite, type Data, type MindContext } from './shared';

type Props = {
    context: MindContext; standaloneSettings: boolean; loading: boolean; busy: boolean; uncertain: boolean;
    refresh: () => void; overview?: Data; settings: Data | null; settingsDraft: Data | null; settingsDirty: boolean;
    settingsError: string; settingsLoading: boolean; settingsFeedback: Copy | null; setSettingsFeedback: (value: Copy | null) => void;
    saveSettings: () => void; loadSettings: () => Promise<void>; autoSubmitDescriptionId: string;
    updateSetting: (name: string, value: string | number | boolean) => void;
    updateSettingsBatch: (patch: Record<string, string | number | boolean>) => void;
    settingField: (name: string, title: Copy, type?: 'number' | 'text' | 'time') => ReactNode;
    writeRecovery: ReactNode; pendingTool?: string; errorTool?: string; clearWriteError: () => void;
    renderedNotice: string; notice: string; sourceExpanded: boolean; setSourceExpanded: (open: boolean) => void;
    write: ApplicationWrite; applicationsRefresh: number; sources: Data[]; contextLoading: boolean; contextError: string;
    loadUnderstanding: () => Promise<void>;
};
export function MindSettingsView({ context, standaloneSettings, loading, busy, uncertain, refresh, overview, settings, settingsDraft,
    settingsDirty, settingsError, settingsLoading, settingsFeedback, setSettingsFeedback, saveSettings, loadSettings, autoSubmitDescriptionId,
    updateSetting, updateSettingsBatch, settingField, writeRecovery, pendingTool, errorTool, clearWriteError, renderedNotice, notice,
    sourceExpanded, setSourceExpanded, write, applicationsRefresh, sources, contextLoading, contextError, loadUnderstanding }: Props) {
    const { t, number, message, date } = useMindLocale();
    const currentMode = activeRunMode(settingsDraft);
    const controlsDisabled = busy || uncertain || settingsLoading;
    const discard = () => {
        setSettingsFeedback(null);
        clearWriteError();
        void loadSettings();
    };
    return <section className="mind-settings-page" aria-label={t('运行设置')}>
            {standaloneSettings && <div className="mind-overview-heading">
                <a className="mind-back" href="/p/mind/main"><ArrowLeft size={15} aria-hidden="true"/>{t('返回 Mind')}</a>
                <Button size="sm" variant="ghost" disabled={loading || busy} onClick={refresh}>{t('刷新')}</Button>
            </div>}
            {settingsError && <div role="alert" className="mind-alert"><p>{message(settingsError)}</p><Button size="sm" variant="outline" onClick={() => void loadSettings()}>{t('重试读取设置')}</Button></div>}
            {settingsLoading && <p role="status">{t('正在读取设置…')}</p>}
            {settingsDraft && <form className="mind-overview" noValidate onSubmit={e => { e.preventDefault(); saveSettings(); }}>
                <SectionPanel title={t('运行模式')} subtitle={t('选择符合你日常习惯的工作方式，保存后生效')}>
                    <div className="mind-presets" role="group" aria-label={t('运行模式')}>
                        {runModePresets.map(preset => {
                            const selected = currentMode === preset.id;
                            return <button key={preset.id} type="button" className="mind-card mind-preset" data-selected={selected ? 'true' : undefined}
                                aria-pressed={selected} disabled={controlsDisabled} onClick={() => updateSettingsBatch(preset.patch)}>
                                <div className="mind-section-heading">
                                    <strong>{t(preset.title)}</strong>
                                    <Badge variant={selected ? 'success' : 'neutral'}>{t(selected ? '当前匹配' : '点击套用')}</Badge>
                                </div>
                                <p className="mind-muted">{t(preset.summary)}</p>
                            </button>;
                        })}
                    </div>
                    {currentMode === 'custom' && <p className="mind-muted">{t('当前为自定义组合；保存将按下方细项生效。')}</p>}
                </SectionPanel>

                <SectionPanel title={t('学习与主动推进')} subtitle={t('控制 Mind 是否从对话学习并在后台推进事项')} flush>
                    <FieldGroup.Root disabled={controlsDisabled}>
                        <SettingRow label={t('从获准的已发送内容学习')} description={t('只从你已发送并获准的对话和反馈中整理偏好。')}>
                            <label className="mind-toggle"><input type="checkbox" checked={settingsDraft.learningEnabled === true} onChange={e => updateSetting('learningEnabled', e.target.checked)}/>{t('从获准的已发送内容学习')}</label>
                        </SettingRow>
                        <SettingRow label={t('允许后台持续推进')} description={t('在预算范围内后台调查问题、跟进目标并核对结果。')}>
                            <label className="mind-toggle"><input type="checkbox" checked={settingsDraft.enabled === true} onChange={e => updateSetting('enabled', e.target.checked)}/>{t('允许后台持续推进')}</label>
                        </SettingRow>
                        <SettingRow label={t('自动提交检查通过的候选')} description={t('只提交候选，仍需审批并核对启用和效果。')}>
                            <label className="mind-toggle"><input type="checkbox" checked={settingsDraft.autoSubmit === true} aria-describedby={autoSubmitDescriptionId} onChange={e => updateSetting('autoSubmit', e.target.checked)}/>{t('自动提交检查通过的候选')}</label>
                            <p id={autoSubmitDescriptionId} className="sr-only">{t('只提交候选，仍需审批并核对启用和效果。')}</p>
                        </SettingRow>
                    </FieldGroup.Root>
                </SectionPanel>

                <SectionPanel title={t('通知与安静时段')} subtitle={t('控制通知打扰预算、原会话跟进询问与静默时间')} flush>
                    <FieldGroup.Root disabled={controlsDisabled}>
                        <SettingRow label={t('启用外部通知')} description={t('需要你拍板或有重要进展时通过通知提醒。')}>
                            <label className="mind-toggle"><input type="checkbox" checked={settingsDraft.notifyEnabled === true} onChange={e => updateSetting('notifyEnabled', e.target.checked)}/>{t('启用外部通知')}</label>
                            {typeof settings?.dailyNotificationLimit === 'number' && settingField('dailyNotificationLimit', '每日即时通知上限')}
                        </SettingRow>
                        <SettingRow label={t('在原会话询问是否跟进')} description={t('发现可改进的问题时，先在原对话询问你是否开始跟进。')}>
                            <label className="mind-toggle"><input type="checkbox" checked={settingsDraft.followUpEnabled === true} onChange={e => updateSetting('followUpEnabled', e.target.checked)}/>{t('在原会话询问是否跟进')}</label>
                            {settingsDraft.followUpEnabled && <div className="mind-time-fields">
                                {settingField('followUpHours', '等待回复的小时数')}
                                <Select label={t('未回复时')} value={settingsDraft.followUpTimeout ?? 'pause'} disabled={controlsDisabled}
                                    onChange={value => updateSetting('followUpTimeout', value)} options={[
                                        { value: 'pause', label: t('暂停') }, { value: 'start', label: t('开始跟进') }, { value: 'cancel', label: t('取消') },
                                    ]}/>
                            </div>}
                        </SettingRow>
                        <SettingRow label={t('安静时段与时区')} description={t('安静时段内不发送即时打扰通知。')}>
                            <div className="mind-time-fields">{settingField('quietStart', '安静时段开始', 'time')}{settingField('quietEnd', '安静时段结束', 'time')}</div>
                            {settingField('timezone', '时区', 'text')}
                        </SettingRow>
                    </FieldGroup.Root>
                </SectionPanel>

                <details className="mind-advanced-settings" open={Boolean(settingsDraft.mainModel || settingsDraft.mainProviderId || typeof settings?.dailyRunLimit === 'number')}>
                    <summary>{t('模型与后台预算（高级）')}</summary>
                    <SectionPanel title={t('模型与后台预算')} flush>
                        <FieldGroup.Root disabled={controlsDisabled}>
                            <SettingRow label={t('模型')} description={t('留空时使用系统默认模型。')}>
                                {settingField('mainModel', '主模型（留空使用默认）', 'text')}
                                <details><summary>{t('指定执行提供方')}</summary>{settingField('mainProviderId', '主 Provider ID（可选）', 'text')}</details>
                            </SettingRow>
                            <SettingRow label={t('后台预算')} description={t('费用与 token：{0}', text(overview?.budget?.summary, t('未知')))}>
                                {typeof overview?.budget?.limit === 'number' && <p className="mind-muted">{t('今日后台启动：{0} / {1}；新机会调查：{2} / {3}',
                                    number(overview.budget.starts), number(overview.budget.limit), number(overview.budget.opportunities), number(overview.budget.opportunityLimit))}</p>}
                                {typeof settings?.dailyRunLimit === 'number' ? settingField('dailyRunLimit', '每日后台启动上限') : <p className="mind-muted">{t('每日后台启动上限：服务尚未提供可修改的预算。')}</p>}
                                {typeof settings?.dailyOpportunityLimit === 'number' && settingField('dailyOpportunityLimit', '其中新机会调查上限')}
                            </SettingRow>
                        </FieldGroup.Root>
                    </SectionPanel>
                </details>

                {(errorTool === 'settings' || pendingTool === 'settings') && writeRecovery}
                {settingsDirty && <span className="sr-only" role="status">{t('有未保存的设置更改。')}</span>}
                <StickyFormBar
                    dirty={settingsDirty}
                    saving={busy && pendingTool === 'settings'}
                    message={settingsFeedback ? t(settingsFeedback) : undefined}
                    onDiscard={discard}
                    saveLabel={t('保存设置')}
                    discardLabel={t('重新读取')}
                />
                {!settingsDirty && <div className="mind-actions">
                    <Button type="submit" size="sm" variant="outline" disabled={controlsDisabled || typeof settings?.revision !== 'number'}>{t('保存设置')}</Button>
                    <Button variant="ghost" size="sm" type="button" disabled={controlsDisabled} onClick={discard}>{t('重新读取')}</Button>
                </div>}
            </form>}
            {errorTool !== 'settings' && pendingTool !== 'settings' && writeRecovery}
            {renderedNotice && notice !== '设置已保存。' && <p className="mind-notice" role="status">{renderedNotice}</p>}
            <details className="mind-source-settings" onToggle={e=>setSourceExpanded(e.currentTarget.open)}>
                <summary>{t('数据来源与应用只读授权（高级）')}</summary>
                {sourceExpanded && <section className="mind-overview">
                    <div className="mind-cards">
                        <article className="mind-card"><h3>{t('学习范围')}</h3><p>{overview?.settings?.learningEnabled === false || settings?.learningEnabled === false ? t('学习已暂停') : overview?.settings?.learningEnabled === true || settings?.learningEnabled === true ? t('从获准的已发送内容学习') : t('学习状态尚待确认')}</p><p className="mind-muted">{t('Mind 只学习获准的已发送内容。')}</p></article>
                        <article className="mind-card"><h3>{t('能力与接入健康')}</h3><p>{message(text(overview?.health?.summary, '尚无真实调用验证记录'))}</p>{overview?.health?.lastVerifiedAt && <p className="mind-muted">{t('最近验证：{0}', date(overview.health.lastVerifiedAt))}</p>}{overview?.health?.lastCheckAt && <p className="mind-muted">{t('最近检查：{0}', date(overview.health.lastCheckAt))}</p>}{overview?.health?.current?.stopRequested && !overview?.health?.current?.stopConfirmed && <p className="mind-blocker">{t('已请求停止，原执行尚未确认停止。')}</p>}{overview?.health?.error && <p className="mind-blocker">{text(overview.health.error)}</p>}</article>
                    </div>
                    <Applications context={context} busy={busy} uncertain={uncertain} write={write} refresh={applicationsRefresh}/>
                    <SectionPanel title={t('来源覆盖')}>
                        {contextLoading && <p role="status">{t('正在读取来源同步信息…')}</p>}
                        {contextError && <div role="alert"><p>{message(contextError)}</p><Button size="sm" variant="outline" onClick={() => void loadUnderstanding()}>{t('重试来源读取')}</Button></div>}
                        {!sources.length && <Empty>{t('尚无可展示的来源同步信息。')}</Empty>}
                        {sources.map((source, i) => <article className="mind-card" key={source.id ?? i}><h3>{text(source.name, text(source.sourceIdentity, text(source.moduleId, t('来源'))))}</h3><p>{source.status ? label(t, source.status) : t('已记录同步水位')} · {t('最近同步：{0}', date(source.lastSyncedAt ?? source.capturedAt ?? source.updatedAt))}</p><p className="mind-muted">{source.coverage?.complete === true ? t('当前声明范围完整') : t('覆盖范围尚不完整或未确认')}</p>{(source.gap ?? source.coverage?.gap) && <p className="mind-blocker">{text(source.gap, text(source.coverage?.gap))}</p>}</article>)}
                        <details><summary>{t('实际自主范围与限制')}</summary><p>{message(text(overview?.autonomy?.summary, '自主范围尚未由服务提供。设置不会授予新的应用权限。'))}</p><p className="mind-muted">{t('暂停先阻止新动作；正在执行的动作须核对停止。Mind 的遗忘不自动清理 Chat、Provider 历史和已产生的外部效果。')}</p></details>
                    </SectionPanel>
                </section>}
            </details>
        </section>;
}
