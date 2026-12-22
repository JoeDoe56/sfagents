/**
 * The agent tree's shape, built from the threads that exist (not from the
 * grants): "You" at the top, each agent the person has messaged under it,
 * and under every agent the threads it started, down to their real depth
 * (A → B#1 → C#1, A → B#2 → C#2). Agents nobody has messaged go last.
 * No DOM here, so it can be tested on its own.
 */

/**
 * @param {{id: string}[]} agents   every loaded agent
 * @param {{key: string, agents: [string, string], instance: number, busy?: boolean, writer?: string, parent?: string}[]} threads
 * @param {string[]} messaged       agents the person has a conversation with (main first)
 * @param {string[]} [working]     agents at work in their own conversation with the person
 * @returns {{you: object[], others: object[]}}  nodes: {id, agent, thread?, instance?, busy, yours, children}
 */
export function layoutThreads(agents, threads, messaged, working = []) {
  const byId = new Map(agents.map((a) => [a.id, a]));
  const used = new Set();
  // A thread's writer and the agent it wrote to.
  const ends = (t) => {
    const writer = t.writer ?? t.agents[0];
    return { writer, replier: t.agents[0] === writer ? t.agents[1] : t.agents[0] };
  };
  const childrenOf = (agentId, inThread, path) =>
    threads
      .filter((t) => ends(t).writer === agentId && (t.parent ?? null) === (inThread ?? null) && !path.includes(t.key))
      .sort((a, b) => ends(a).replier.localeCompare(ends(b).replier) || a.instance - b.instance)
      .map((t) => {
        const id = ends(t).replier;
        used.add(id);
        return { id, agent: byId.get(id) ?? null, thread: t.key, instance: t.instance, busy: !!t.busy, yours: false, children: childrenOf(id, t.key, [...path, t.key]) };
      });
  const you = messaged
    .filter((id) => byId.has(id))
    .map((id) => {
      used.add(id);
      return { id, agent: byId.get(id), busy: working.includes(id), yours: true, children: childrenOf(id, null, []) };
    });
  const others = agents.filter((a) => !used.has(a.id)).map((a) => ({ id: a.id, agent: a, busy: false, yours: false, unused: true, children: [] }));
  return { you, others };
}
