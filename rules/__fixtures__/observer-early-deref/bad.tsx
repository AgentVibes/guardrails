import { observer } from "mobx-react-lite";
import { Title } from "./Title";
import { Clock } from "@/ui/Clock";
import * as Parts from "../parts";

interface CardModel {
  title: string;
  now: number;
  count: number;
}

const Local = observer(({ count }: { count: number }) => <i>{count}</i>);

// 1, 2: a destructured model; relative and aliased imports
export const Card = observer(({ model }: { model: CardModel }) => (
  <section>
    <Title text={model.title} />
    <Clock now={model.now} />
  </section>
));

// 3, 4: props.model.field; a component of the same file, and one with children
export const Panel = observer(function Panel(props: { model: CardModel }) {
  return (
    <Title text={props.model.title}>
      <Local count={props.model.count} />
    </Title>
  );
});

// 5, 6: a store, and a component read off a namespace import
export const Page = observer(function Page({ store }: { store: CardModel }) {
  return (
    <>
      <Local count={store.count} />
      <Parts.Header text={store.title} />
    </>
  );
});

// 7: props.store.field
export const Side = observer((props: { store: CardModel }) => <Title text={props.store.title} />);
