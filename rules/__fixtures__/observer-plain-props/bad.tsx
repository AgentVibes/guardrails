import { memo } from "react";
import { observer } from "mobx-react-lite";

// 1: a named function, props not destructured
export const Badge = observer(function Badge(props: { title: string; busy: boolean }) {
  return <b aria-busy={props.busy}>{props.title}</b>;
});

// 2: destructured, readonly, an arrow function
export const Price = observer(({ amount }: { readonly amount: number }) => <b>{amount}</b>);

// 3: a union of literals
export const Dot = observer(({ tone }: { tone: "red" | "green" | undefined }) => (
  <i className={tone} />
));

// 4: an array of plain values
export const Tags = observer(({ tags }: { readonly tags: readonly string[] }) => (
  <p>{tags.join(", ")}</p>
));

// 5: a callback beside the value does not make it a model
export const Toggle = observer(({ on, onFlip }: { on: boolean; onFlip: () => void }) => (
  <button onClick={onFlip}>{String(on)}</button>
));

// 6: wrapped once more, a parenthesized union in an array, an optional field
export const Lines = memo(
  observer(function Lines(props: { lines?: (string | number)[] }) {
    return <p>{props.lines?.length}</p>;
  }),
);
