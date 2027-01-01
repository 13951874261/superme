import React, { useEffect, useMemo, useState } from 'react';
import SpeakButton from './SpeakButton';
import MemoryAidPanel from './MemoryAidPanel';
import { buildReviewExampleSlots, extractReviewExampleList } from '../utils/reviewExampleSlots';

const SLOT_COUNT = 4;

interface FlashCardExampleMemoryAlignProps {
  wordId: string;
  wordText: string;
  payload: Record<string, any> | null | undefined;
  /** 句子类型不展示例句槽，仅展示记忆辅助纵向栈 */
  hideExamples?: boolean;
  /** expand=图1 展开按钮（默认）；scroll=固定 4 槽对齐，多余例句左列滚动 */
  extraMode?: 'expand' | 'scroll';
}

export default function FlashCardExampleMemoryAlign({
  wordId,
  wordText,
  payload,
  hideExamples = false,
  extraMode = 'expand',
}: FlashCardExampleMemoryAlignProps) {
  const examples = useMemo(() => extractReviewExampleList(payload), [payload]);
  const [expanded, setExpanded] = useState(false);

  useEffect(() => {
    setExpanded(false);
  }, [wordId]);

  const { slots, extra } = useMemo(() => buildReviewExampleSlots(examples), [examples]);
  const scrollMode = extraMode === 'scroll';
  const scrollItems = useMemo(() => {
    if (!scrollMode) return [] as Array<{ en: string; zh: string } | null>;
    const pad = Math.max(0, SLOT_COUNT - examples.length);
    return [...examples, ...Array.from({ length: pad }, () => null)];
  }, [scrollMode, examples]);

  const renderExampleSlot = (ex: { en: string; zh: string } | null, index: number) => (
    <div
      key={`ex-${index}`}
      data-ex-slot={index}
      className={
        ex
          ? 'bg-slate-50 border border-slate-100 rounded-xl p-3 shrink-0'
          : 'bg-slate-50/60 border border-dashed border-slate-200 rounded-xl p-3 min-h-[72px] flex items-center justify-center shrink-0'
      }
    >
      {ex ? (
        <>
          <div className="flex items-start justify-between gap-2 mb-1">
            <span className="text-[10px] font-black text-blue-600 uppercase tracking-wider">
              例句 {index + 1}
            </span>
            {ex.en && (
              <SpeakButton text={ex.en} title="播放例句" className="w-6 h-6 shrink-0" iconClassName="w-3 h-3" />
            )}
          </div>
          <div className="text-sm font-medium text-slate-800 leading-relaxed">{ex.en}</div>
          {ex.zh ? <div className="text-xs text-slate-500 mt-0.5 leading-relaxed">{ex.zh}</div> : null}
        </>
      ) : (
        <span className="text-[11px] text-slate-400 font-medium">暂无例句</span>
      )}
    </div>
  );

  if (hideExamples) {
    return (
      <div className="border-t border-slate-100 pt-3 mt-1">
        <MemoryAidPanel wordId={wordId} wordText={wordText} variant="reviewStack" />
      </div>
    );
  }

  return (
    <div className="border-t border-slate-100 pt-3 mt-1">
      <div className="text-[10px] font-black text-slate-500 uppercase tracking-wider mb-2">
        例句 ↔ 记忆辅助
      </div>
      <div className="grid grid-cols-1 md:grid-cols-2 gap-3 items-start">
        <div
          className={`flex flex-col gap-2 ${
            scrollMode ? 'max-h-[520px] overflow-y-auto overscroll-contain pr-1' : ''
          }`}
        >
          {scrollMode && scrollItems.map((ex, i) => renderExampleSlot(ex, i))}
          {!scrollMode && !expanded && slots.map((ex, i) => renderExampleSlot(ex, i))}
          {!scrollMode && expanded && (
            <div className="flex flex-col gap-2">
              {examples.map((ex, i) => (
                <div key={`ex-full-${i}`} className="bg-slate-50 border border-slate-100 rounded-xl p-3 shrink-0">
                  <div className="flex items-start justify-between gap-2 mb-1">
                    <span className="text-[10px] font-black text-blue-600 uppercase tracking-wider">
                      例句 {i + 1}
                    </span>
                    {ex.en && (
                      <SpeakButton text={ex.en} title="播放例句" className="w-6 h-6 shrink-0" iconClassName="w-3 h-3" />
                    )}
                  </div>
                  <div className="text-sm font-medium text-slate-800 leading-relaxed">{ex.en}</div>
                  {ex.zh ? <div className="text-xs text-slate-500 mt-0.5 leading-relaxed">{ex.zh}</div> : null}
                </div>
              ))}
              {examples.length === 0 && (
                <div className="bg-slate-50/60 border border-dashed border-slate-200 rounded-xl p-3 text-center text-[11px] text-slate-400 shrink-0">
                  暂无例句
                </div>
              )}
            </div>
          )}
          {!scrollMode && extra.length > 0 && (
            <button
              type="button"
              onClick={() => setExpanded((v) => !v)}
              className="text-[11px] font-bold text-[#FF5722] hover:text-orange-700 py-1.5 self-start shrink-0"
            >
              {expanded ? '收起为 4 槽对齐' : `查看更多（${extra.length}）`}
            </button>
          )}
        </div>

        <div className="flex flex-col gap-2">
          <MemoryAidPanel
            wordId={wordId}
            wordText={wordText}
            variant="reviewStack"
            stackClassName="flex flex-col gap-2"
          />
        </div>
      </div>
    </div>
  );
}
