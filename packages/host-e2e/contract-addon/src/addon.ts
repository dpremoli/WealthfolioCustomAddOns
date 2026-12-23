import type { AddonEnableFunction } from "@wealthfolio/addon-sdk";
import { createElement, useEffect, useState } from "react";
import { runScenario, scenarios, type Outcome } from "../../src/contract/scenarios";

/**
 * Runs the contract scenarios against the real host, through this add-on's own `ctx`: the host's SDK
 * bridge, its permission guard and its server, in the sandbox. One after another, because they share
 * one database. The outcomes appear as JSON in `<pre data-testid="contract">` once all are done,
 * under a heading that is always there.
 */
const enable: AddonEnableFunction = (ctx) => {
  // Started once here, not per render: the page may mount more than once.
  const today = new Date();
  const done = (async () => {
    const outcomes: Record<string, Outcome> = {};
    for (const s of scenarios) outcomes[s.id] = await runScenario(s, ctx, { today });
    return JSON.stringify(outcomes, null, 1);
  })();

  const Outcomes = () => {
    const [text, setText] = useState("running");
    useEffect(() => {
      void done.then(setText);
    }, []);
    // The heading never changes: it is what the test waits for to know the page is up, whether or
    // not the scenarios have finished by then. The `pre` says "running" until they have.
    return createElement(
      "div",
      null,
      createElement("h1", null, "Contract scenarios"),
      createElement("pre", { "data-testid": "contract" }, text)
    );
  };
  ctx.router.add({ id: "contract", path: "/addons/wf-contract", component: Outcomes });
};

export default enable;
