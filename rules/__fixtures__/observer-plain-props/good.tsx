import type { ReactNode } from "react";
import { observer } from "mobx-react-lite";

interface BadgeModel {
  title: string;
}
interface DraftStore {
  text: string;
}
interface BadgeProps {
  title: string;
}

// one model, and a model with callbacks
export const Badge = observer(function Badge(props: { readonly model: BadgeModel }) {
  return <b>{props.model.title}</b>;
});
export const Editable = observer(
  ({ store, onEdit }: { store: DraftStore; onEdit: () => void }) => (
    <button onClick={onEdit}>{store.text}</button>
  ),
);

// a model with an id or a test id beside it still has something to observe
export const Tagged = observer(({ model, testID }: { model: BadgeModel; testID: string }) => (
  <b data-testid={testID}>{model.title}</b>
));

// a model under another name, known by its type
export const Draft = observer(({ draft, wide }: { draft: DraftStore; wide: boolean }) => (
  <b data-wide={wide}>{draft.text}</b>
));

interface RowVM {
  title: string;
}
export const Row = observer(({ row, wide }: { row: RowVM; wide: boolean }) => (
  <b data-wide={wide}>{row.title}</b>
));

// an id, with the store read here
declare function useRootStore(): { cards: { title(id: string): string } };
declare const rootStore: { cards: { title(id: string): string } };
export const ById = observer(({ id }: { id: string }) => {
  const { cards } = useRootStore();
  return <b>{cards.title(id)}</b>;
});
export const Global = observer(({ id }: { id: string }) => <b>{rootStore.cards.title(id)}</b>);

// no plain field: children, callbacks that take or return plain values
export const Frame = observer(({ children }: { children: ReactNode }) => <div>{children}</div>);
export const Picker = observer(({ onPick }: { onPick: (id: string) => boolean }) => (
  <button onClick={() => onPick("a")}>pick</button>
));

// an object or a callback that may be missing is not a plain value
interface Station {
  name: string;
}
export const Stop = observer(({ station }: { station: Station | undefined }) => (
  <b>{station?.name}</b>
));
export const Last = observer(({ station }: { station: Station | null }) => <b>{station?.name}</b>);
export const Picked = observer(({ station }: { station: Station | "none" | null }) => (
  <b>{typeof station}</b>
));
export const Close = observer(({ onClose }: { onClose: (() => void) | undefined }) => (
  <button onClick={onClose}>close</button>
));

// a named props type: its fields are not here
export const Named = observer((props: BadgeProps) => <b>{props.title}</b>);

// not an observer
export const Plain = ({ title }: { title: string }) => <b>{title}</b>;

// a function inside an observer is not the observer
export const Outer = observer(({ model }: { model: BadgeModel }) => {
  const label = (p: { text: string }) => p.text;
  return <b>{label({ text: model.title })}</b>;
});

// ast-grep-ignore: observer-plain-props -- draws a constant of the build
export const Localised = observer(({ id }: { id: string }) => <b>{id}</b>);
