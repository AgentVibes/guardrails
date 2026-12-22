import { observer } from "mobx-react-lite";
import { Input, Kit } from "some-kit";
import Slider from "@scope/slider";
import { Title } from "./Title";

interface CardModel {
  title: string;
  volume: number;
  header: { title: string };
  save(): void;
}

// the model itself, and a small model of it under a name that says so
export const Card = observer(({ model }: { model: CardModel }) => (
  <section>
    <Title model={model} />
    <Title model={model.header} />
    <Title headerModel={model.header} />
  </section>
));

// actions
export const Actions = observer((props: { model: CardModel }) => (
  <Title onPress={props.model.save} />
));

// a kit control cannot take the app's model
export const Form = observer(({ model }: { model: CardModel }) => (
  <form>
    <Input value={model.title} />
    <Kit.Input value={model.title} />
    <Slider value={model.volume} />
  </form>
));

// a plain element, a key, a value made here, another object
export const Row = observer(({ model, row }: { model: CardModel; row: CardModel }) => (
  <label title={model.title}>
    <Title key={model.title} />
    <Title text={`${model.title}!`} />
    <Title text={row.title} />
  </label>
));

// not an observer: missing-observer is the rule for this one
export const Quiet = ({ model }: { model: CardModel }) => <Title text={model.title} />;

export const Known = observer(({ model }: { model: CardModel }) => (
  <Title
    // ast-grep-ignore: observer-early-deref -- the header is a model of its own
    header={model.header}
  />
));
