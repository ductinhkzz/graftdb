import { useEffect, useState } from 'react';
import { Input } from '@/components/ui/input';

export interface NumericInputProps {
  readonly id?: string;
  readonly value: number | undefined;
  readonly min: number;
  readonly max?: number;
  readonly placeholder?: string;
  readonly allowEmpty?: boolean;
  readonly onCommit: (next: number | undefined) => void;
}

/**
 * Controlled integer input that keeps local draft text while editing/clearing
 * and commits valid bounded integers immediately on change or blur.
 */
export function NumericInput({
  id,
  value,
  min,
  max,
  placeholder,
  allowEmpty = false,
  onCommit,
}: NumericInputProps) {
  const [draft, setDraft] = useState<string>(value !== undefined ? String(value) : '');

  useEffect(() => {
    setDraft(value !== undefined ? String(value) : '');
  }, [value]);

  const commitDraft = (raw: string): void => {
    const trimmed = raw.trim();
    if (trimmed.length === 0) {
      if (allowEmpty) {
        onCommit(undefined);
      } else {
        setDraft(value !== undefined ? String(value) : '');
      }
      return;
    }
    const parsed = Number.parseInt(trimmed, 10);
    if (!Number.isFinite(parsed) || String(parsed) !== trimmed) {
      setDraft(value !== undefined ? String(value) : '');
      return;
    }
    if (parsed < min || (max !== undefined && parsed > max)) {
      setDraft(value !== undefined ? String(value) : '');
      return;
    }
    onCommit(parsed);
  };

  return (
    <Input
      id={id}
      type="text"
      inputMode="numeric"
      placeholder={placeholder}
      value={draft}
      onChange={(e) => {
        const nextRaw = e.target.value;
        setDraft(nextRaw);
        const trimmed = nextRaw.trim();
        if (trimmed.length === 0) {
          if (allowEmpty) onCommit(undefined);
          return;
        }
        const parsed = Number.parseInt(trimmed, 10);
        if (
          Number.isFinite(parsed) &&
          String(parsed) === trimmed &&
          parsed >= min &&
          (max === undefined || parsed <= max)
        ) {
          onCommit(parsed);
        }
      }}
      onBlur={() => commitDraft(draft)}
    />
  );
}
