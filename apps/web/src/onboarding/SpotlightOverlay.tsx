import { useRef } from 'react';
import { AnimatePresence, motion } from 'framer-motion';
import { STEPS } from './steps';
import { useSpotlightRect } from './useSpotlightRect';

export interface SpotlightOverlayProps {
  step: number;
  onAdvance: (next: number) => void;
  onSkip: () => void;
}

const TOTAL_STEPS = STEPS.length;
const CUTOUT_PADDING = 8;

/**
 * Full-screen spotlight overlay driving the 4-step onboarding tour.
 * The only file in the codebase permitted to import framer-motion.
 */
export function SpotlightOverlay({ step, onAdvance, onSkip }: SpotlightOverlayProps) {
  // Checked once on mount; kept in a ref so it never triggers a re-render.
  const reducedMotionRef = useRef<boolean>(
    typeof window !== 'undefined' &&
      window.matchMedia('(prefers-reduced-motion: reduce)').matches
  );

  const index = Math.min(Math.max(step, 1), TOTAL_STEPS) - 1;
  const current = STEPS[index];
  const rect = useSpotlightRect(current?.targetKey ?? null);

  const isLast = step >= TOTAL_STEPS;

  function handleNext() {
    if (isLast) {
      onSkip();
    } else {
      onAdvance(step + 1);
    }
  }

  const content = (
    <div className="fixed inset-0 z-50">
      {/* Backdrop with cutout */}
      {rect ? (
        <div
          className="absolute rounded-md ring-2 ring-beacon"
          style={{
            top: rect.top - CUTOUT_PADDING,
            left: rect.left - CUTOUT_PADDING,
            width: rect.width + CUTOUT_PADDING * 2,
            height: rect.height + CUTOUT_PADDING * 2,
            boxShadow: '0 0 0 9999px color-mix(in srgb, var(--color-basalt) 80%, transparent)',
          }}
        />
      ) : (
        <div className="absolute inset-0 bg-basalt/80" />
      )}

      {/* Callout */}
      <Callout
        step={step}
        total={TOTAL_STEPS}
        heading={current?.heading ?? ''}
        body={current?.body ?? ''}
        rect={rect}
        onNext={handleNext}
        onSkip={onSkip}
        isLast={isLast}
      />
    </div>
  );

  if (reducedMotionRef.current) {
    return content;
  }

  return (
    <AnimatePresence mode="wait">
      <motion.div
        key={step}
        initial={{ opacity: 0, y: 8 }}
        animate={{ opacity: 1, y: 0 }}
        exit={{ opacity: 0, y: -8 }}
        transition={{ duration: 0.2 }}
      >
        {content}
      </motion.div>
    </AnimatePresence>
  );
}

interface CalloutProps {
  step: number;
  total: number;
  heading: string;
  body: string;
  rect: DOMRect | null;
  onNext: () => void;
  onSkip: () => void;
  isLast: boolean;
}

function Callout({ step, total, heading, body, rect, onNext, onSkip, isLast }: CalloutProps) {
  // Fallback: center the callout on screen when there's no target rect.
  const style: React.CSSProperties = rect
    ? {
        top: Math.min(rect.bottom + 16, window.innerHeight - 220),
        left: Math.max(16, Math.min(rect.left, window.innerWidth - 336)),
      }
    : {
        top: '50%',
        left: '50%',
        transform: 'translate(-50%, -50%)',
      };

  return (
    <div
      className="absolute w-80 rounded-md border border-ash/20 bg-console p-5 shadow-lg"
      style={style}
    >
      <div className="mb-2 font-mono text-xs text-beacon">
        {step} of {total}
      </div>
      <h2 className="mb-2 font-display text-lg font-semibold text-bonewhite">{heading}</h2>
      <p className="mb-5 font-body text-sm text-ash">{body}</p>
      <div className="flex items-center justify-between">
        <button
          type="button"
          onClick={onSkip}
          className="font-body text-xs text-ash transition-colors hover:text-bonewhite"
        >
          Skip
        </button>
        <button
          type="button"
          onClick={onNext}
          className="rounded bg-beacon px-3 py-1.5 font-mono text-xs font-medium text-basalt transition-opacity hover:opacity-90"
        >
          {isLast ? 'DONE' : 'NEXT'}
        </button>
      </div>
    </div>
  );
}
