// Mirrors the goal phrasing helpers in the frontend's App.tsx and the quest path in HomeScreen.tsx (getQuestData),
// so the generated journey matches what the onboarding preview showed the user.

export function goalPhrase(goal: string) {
  return goal.trim().replace(/^I will\s+/i, "").replace(/[.!?]+$/, "");
}

export function startingPointPhrase(startingPoint: string) {
  const answer = startingPoint.trim();
  return /^(i|i’m|i'm)\b/i.test(answer) ? answer : `I ${answer}`;
}

export function obstaclePhrase(obstacle: string) {
  return obstacle.trim().replace(/^(i|i’m|i'm)\b\s*/i, "");
}

export function goalStatement(goal: string, startingPoint: string, obstacle: string) {
  return `I will ${goalPhrase(goal)}. Right now ${startingPointPhrase(startingPoint)}, but I ${obstaclePhrase(obstacle)}.`;
}

export type QuestStep = { title: string; focusLabel: string; focus: string; reason: string };

export const CHAPTER_CHALLENGE = {
  title: "Meet the chapter challenge",
  focusLabel: "CHAPTER CHALLENGE",
  reason: "Bring the pieces together and notice how far you've come.",
};

function answerOr(value: string | undefined, fallback: string) {
  const text = value?.trim() ?? "";
  return text.length >= 3 ? text : fallback;
}

export function buildQuestPlan(input: { goal: string; obstacle: string; constraints?: string }) {
  const goal = goalPhrase(answerOr(input.goal, "a goal that matters to you"));
  const obstacle = answerOr(input.obstacle, "the main obstacle you're facing");
  const context = answerOr(input.constraints || input.obstacle, "the time and energy you can realistically give");
  const isBusinessGoal = /\b(business|startup|company|customers?)\b/i.test(goal);

  const steps: QuestStep[] = [
    {
      title: isBusinessGoal ? "Talk to 3 potential customers" : "Define your direction",
      focusLabel: isBusinessGoal ? "YOUR FIRST CONVERSATIONS" : "YOUR DIRECTION",
      focus: isBusinessGoal ? "Ask three people who might use your idea what they need most." : goal,
      reason: isBusinessGoal
        ? "Real conversations help you discover what people need before you invest in building a solution."
        : "A clear destination gives your journey direction.",
    },
    { title: "Name the friction", focusLabel: "WHAT'S IN THE WAY", focus: obstacle, reason: "Understanding the obstacle helps you choose a useful response." },
    { title: "Make a plan that fits", focusLabel: "YOUR REAL-LIFE RHYTHM", focus: context, reason: "A plan shaped around real life is easier to return to." },
    { title: "Take one practical step", focusLabel: "YOUR NEXT MOVE", focus: "Choose one small action you can complete today.", reason: "Small actions turn intention into momentum." },
    { title: "Notice what changed", focusLabel: "WHAT YOU LEARNED", focus: "What felt easier, harder, or different than you expected?", reason: "Noticing what happened helps you build on what works." },
    { title: "Choose what comes next", focusLabel: "YOUR NEXT DIRECTION", focus: `Use what you learned to move toward ${goal}.`, reason: "Progress gives you better information for the next step." },
  ];

  return { goalTitle: goal, chapterTitle: "Find the Opportunity", chapterNumber: 1, steps };
}
