import { Badge, Button, FilterBar, Input, ItemRow, SectionPanel } from '@chrona/web-ui';
import { Plus } from 'lucide-react';
import { useMindLocale } from '../workspace-locale';
import { Empty, label, taskStatus, text, type Data } from './shared';

type Props = {
    rememberOpen: boolean; onRemember: () => void; search: () => void;
    query: string; setQuery: (value: string) => void;
    projectScope: string; setProjectScope: (value: string) => void;
    sessionScope: string; setSessionScope: (value: string) => void;
    contextLoading: boolean; contextError: string; understanding: Data | null; understandings: Data[];
    open: (item: Data) => void; askForget: (item: Data) => void;
};
export function MemoryView({ rememberOpen, onRemember, search, query, setQuery, projectScope, setProjectScope,
    sessionScope, setSessionScope, contextLoading, contextError, understanding, understandings, open, askForget }: Props) {
    const { t, message } = useMindLocale();
    const hasScopeOrQuery = Boolean(query.trim() || projectScope.trim() || sessionScope.trim());
    return <div className="mind-overview">
        <SectionPanel
            title={t('我的偏好与记忆')}
            count={understandings.length || undefined}
            subtitle={t('Mind 从对话和你明确交代中记住的习惯、偏好与项目背景；发现不准确可随时纠正或删除。')}
            action={<Button size="sm" variant="primary" aria-expanded={rememberOpen} onClick={onRemember}><Plus size={14} aria-hidden="true"/>{t('添加偏好')}</Button>}
            flush
        >
            <form className="mind-panel-toolbar" onSubmit={e => { e.preventDefault(); search(); }}>
                <FilterBar
                    searchValue={query}
                    onSearchChange={setQuery}
                    searchLabel={t('搜索理解')}
                    searchPlaceholder={t('搜索偏好、习惯或项目约定…')}
                    onReset={hasScopeOrQuery ? () => { setQuery(''); setProjectScope(''); setSessionScope(''); } : undefined}
                >
                    <Button type="submit" size="sm" variant="outline">{t('搜索')}</Button>
                </FilterBar>
                <details className="mind-scope-filter">
                    <summary>{t('按项目或会话筛选（高级）')}</summary>
                    <div className="mind-time-fields">
                        <Input aria-label={t('项目范围')} value={projectScope} onChange={e => setProjectScope(e.target.value)} placeholder={t('项目 ID（可选）')}/>
                        <Input aria-label={t('会话范围')} value={sessionScope} onChange={e => setSessionScope(e.target.value)} placeholder={t('会话 ID（可选）')}/>
                    </div>
                </details>
            </form>

            {contextLoading && <p className="mind-panel-note" role="status">{t('正在读取相关理解…')}</p>}
            {contextError && <div role="alert" className="mind-alert"><p>{message(contextError)}</p><Button size="sm" variant="outline" onClick={() => search()}>{t('重试读取理解')}</Button></div>}
            {understanding?.truncated && <p className="mind-panel-note mind-muted">{t('当前理解已按范围和大小截断，可缩小搜索继续查看。')}</p>}

            {understanding && !understandings.length && !contextLoading && <div className="mind-panel-empty">
                <Empty>{t(hasScopeOrQuery ? '没有匹配的偏好或记忆。' : 'Mind 还没有记录你的偏好。你可以直接点击“添加偏好”，例如“回复尽量简短”或“报告用中文”。')}</Empty>
            </div>}

            {understandings.length > 0 && <ul className="ui-item-list mind-memory-list">
                {understandings.map(item => {
                    const scopeLabel = item.scope?.projectId
                        ? t('适用范围：项目 {0}', item.scope.projectId)
                        : t(item.scope?.sessionId ? '适用范围：此会话' : '适用范围：全局');
                    const statusText = item.status && item.status !== 'active' ? ` · ${taskStatus(t, item)}` : '';
                    return <li key={item.id}>
                        <ItemRow
                            title={text(item.value, text(item.summary))}
                            badge={<Badge variant={item.explicitness === 'explicit' ? 'accent' : 'neutral'}>{label(t, item.explicitness)}</Badge>}
                            subtitle={`${scopeLabel}${statusText}`}
                            onClick={() => open(item)}
                            primaryAction={<>
                                <Button size="xs" variant="outline" onClick={() => open(item)}>{t('依据与纠正')}</Button>
                                <Button size="xs" variant="ghost" onClick={() => askForget({ ...item, kind: 'understanding' })}>{t('忘记这条理解')}</Button>
                            </>}
                        />
                    </li>;
                })}
            </ul>}
        </SectionPanel>
    </div>;
}
