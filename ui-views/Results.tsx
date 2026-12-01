import { Button, Markdown } from '@chrona/web-ui';
import { useMindLocale } from '../workspace-locale';
import { Technical, text, titleFor, type Data } from './shared';

export function ResultText({ value, plain = false }: { value: string; plain?: boolean }) {
    return plain ? <pre className="mind-plain">{value}</pre> : <Markdown content={value}/>;
}
export function longResult(value: string) {
    return value.length > 220 || value.split('\n').length > 3;
}
export function resultExcerpt(value: string) {
    const firstLine = value.split('\n').find(line => line.trim()) ?? '';
    const summary = firstLine.replace(/^\s*(?:#{1,6}|[-*]|\d+\.)\s+/, '');
    return summary.length > 88 ? `${summary.slice(0, 88).trimEnd()}…` : summary;
}
export function Artifact({ artifact, goal, plain }: { artifact: Data; goal: string; plain: boolean }) {
    const { t, message } = useMindLocale();
    const title = titleFor(t, text(artifact.title, text(artifact.name, t('{0} · 成果', titleFor(t, goal)))));
    const body = text(artifact.body, text(artifact.content?.text, text(artifact.content, text(artifact.text))));
    return <article className="mind-artifact">
        <h4>{title}</h4>
        {body && <ResultText value={body} plain={plain || artifact.format === 'text'}/>}
        {typeof artifact.url === 'string' && /^(https?:\/\/|\/(?![/\\]))/i.test(artifact.url) && <a href={artifact.url} rel="noopener noreferrer">{t('打开成果')}</a>}
        <p className="mind-muted">{text(artifact.verification?.summary, artifact.status ? message(text(artifact.status)) : t('验证范围尚未提供'))}</p>
        <Technical facts={{ '原始标题': artifact.title, '成果 ID': artifact.id, '成果引用': artifact.ref }}/>
    </article>;
}
export function Evidence({ items, disabled, onForget }: { items: Data[]; disabled: boolean; onForget: (item: Data) => void }) {
    const { t, date } = useMindLocale();
    return <div className="mind-evidence">{items.length ? items.map((e, i) => <blockquote key={e.id ?? i}><p>{text(e.content?.text, text(e.text, text(e.boundedContent, t('来源内容未提供'))))}</p><footer>{text(e.sourceIdentity, text(e.source, t('来源')))} · {text(e.object?.id, text(e.objectRef?.id, text(e.objectRef)))} · {date(e.occurredAt ?? e.receivedAt)}{e.retractedAt ? t(' · 已撤回') : ''}{e.content?.truncated ? t(' · 内容已截断') : ''}</footer>
        <Button variant="outline" size="xs" disabled={disabled} aria-label={`${t('忘记这条依据')} · ${text(e.id)}`} onClick={() => onForget(e)}>{t('忘记这条依据')}</Button>
    </blockquote>) : <p className="mind-muted">{t('暂无依据。')}</p>}</div>;
}
