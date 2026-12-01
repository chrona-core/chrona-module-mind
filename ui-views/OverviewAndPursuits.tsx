import type { ReactNode } from 'react';
import { FilterBar, SectionPanel, Select } from '@chrona/web-ui';
import { Button } from '@chrona/web-ui';
import { useMindLocale } from '../workspace-locale';
import { Empty, type Data } from './shared';

type Props = {
    decisions: Data[]; ongoing: Data[]; results: Data[]; pursuits: Data[];
    filteredPursuits: Data[]; overview?: Data; loading: boolean;
    improvementFilter: string; setImprovementFilter: (filter: string) => void;
    taskSearch: string; setTaskSearch: (value: string) => void;
    next?: string; loadMore: () => void;
    rows: (items: Data[], tone?: 'decision' | 'result') => ReactNode;
    deliveries: ReactNode; deliveryCount: number; showDeliveries: boolean; onReport: () => void;
};
export function OverviewAndPursuits({ decisions, ongoing, results, pursuits, filteredPursuits, overview, loading,
    improvementFilter, setImprovementFilter, taskSearch, setTaskSearch, next, loadMore, rows, deliveries, deliveryCount, showDeliveries, onReport }: Props) {
    const { t } = useMindLocale();
    const hasFilter = improvementFilter !== 'all' || taskSearch.trim().length > 0;
    const decisionIds = new Set(decisions.map(item => item.id));
    const nonDecisionPursuits = pursuits.filter(item => !decisionIds.has(item.id)).length;
    const filterOptions = [
        { value: 'all', label: t('全部状态') },
        { value: 'ongoing', label: t('跟进中') },
        { value: 'done', label: t('已完成') },
        { value: 'paused', label: t('已暂停') },
        { value: 'ended', label: t('已结束') },
    ];
    return <div className="mind-overview">
        {decisions.length > 0 && <SectionPanel title={t('待你处理')} count={decisions.length} tone="warning"
            subtitle={t('需要你拍板、补充要求或验收结果')}>
            {rows(decisions, 'decision')}
        </SectionPanel>}

        {!loading && overview && !decisions.length && !pursuits.length && !results.length && <SectionPanel title={t('跟进事项')} subtitle={t('Mind 持续跟进的问题、目标与核验结果')}>
            <Empty>{t('暂无跟进事项。遇到不好用的地方或有长期目标时，点击右上角“报告问题”。')}</Empty>
            <div><Button variant="outline" size="sm" onClick={onReport}>{t('报告问题')}</Button></div>
        </SectionPanel>}

        {(nonDecisionPursuits > 0 || hasFilter) && <SectionPanel
            title={t('跟进记录')}
            count={filteredPursuits.length}
            subtitle={ongoing.length || results.length
                ? t('跟进中 {0} · 已完成 {1}', ongoing.length, results.length)
                : t('按状态或关键词查看历史跟进记录')}
            flush
        >
            <div className="mind-panel-toolbar">
                <FilterBar
                    searchValue={taskSearch}
                    onSearchChange={setTaskSearch}
                    searchLabel={t('搜索跟进事项')}
                    searchPlaceholder={t('搜索事项标题或进展…')}
                    onReset={hasFilter ? () => { setImprovementFilter('all'); setTaskSearch(''); } : undefined}
                >
                    <Select
                        hideLabel
                        label={t('改进状态')}
                        value={improvementFilter}
                        onChange={setImprovementFilter}
                        options={filterOptions}
                    />
                </FilterBar>
            </div>
            {filteredPursuits.length > 0
                ? rows(filteredPursuits)
                : !loading && overview && <div className="ui-bounded-footer">
                    <span>{t('此筛选没有匹配的事项，可切换状态或清空搜索。')}</span>
                </div>}
            {next && <div className="ui-bounded-footer">
                <span>{t('还有更多历史记录')}</span>
                <Button size="xs" variant="outline" disabled={loading} onClick={loadMore}>{t('加载更多改进')}</Button>
            </div>}
        </SectionPanel>}

        {(showDeliveries || deliveryCount > 0 || improvementFilter === 'ended') && <details className="mind-delivery-drawer" open={showDeliveries || deliveryCount > 0 ? true : undefined}>
            <summary>{deliveryCount > 0 ? t('代码改动提案（{0}）', deliveryCount) : t('代码改动提案')}</summary>
            {deliveries}
        </details>}
    </div>;
}
