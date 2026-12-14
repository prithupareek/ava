// Prints what the owner asked to have fixed, and what the assistant noticed going wrong.
//
//   npm run report [days]                       the report
//   npm run report -- done <id> "<what changed>"  close a piece of feedback as fixed. The
//                                               assistant then knows, and tells the owner
//                                               the next time it starts.
import { closeFeedback, report } from "./feedback";

const [first, id, ...rest] = process.argv.slice(2);
if (first === "done") {
  const what = rest.join(" ").trim();
  if (!Number.isInteger(Number(id)) || !what) {
    console.error('Usage: npm run report -- done <id> "<what changed, in a sentence the owner would understand>"');
    process.exit(1);
  }
  console.log(closeFeedback(Number(id), what) ? `Closed [${id}] as fixed.` : `Nothing open with id ${id}.`);
} else {
  const days = Number(first) || 14;
  console.log(report(Date.now() - days * 24 * 3600_000));
}
