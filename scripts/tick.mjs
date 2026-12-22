/**
 * المُجدوِل — يشغّل مهام هذا المستودع في وقتها (‎.github/workflows/tick.yml).
 *
 * جدولة GitHub «أفضل جهد»: مهمّة مضبوطة كل ١٠ دقائق كانت تعمل كل ٥–٨ ساعات.
 * أمّا workflow_dispatch فيعمل فوراً. لذا تنتظر كل دورة ١٠ دقائق بمؤقّت بيئة
 * `ticker` (انتظار لا يشغل جهازاً)، ثم تطلب المستحقّ، ثم تطلب الدورة التالية.
 *
 * ⚠️ بلا المؤقّت تصير السلسلة حلقة سريعة، فلا تُطلب الدورة التالية إلا إن
 * انتظرت هذه فعلاً. وجدولة tick.yml تُعيد بدء السلسلة إن انقطعت.
 */
import { pathToFileURL } from 'node:url';

const MIN = 60 * 1000;
// أقلّ من الدورة بقليل: ثوانٍ من التأخّر لا يجوز أن تُضيع دورة كاملة
const EVERY = { 'sync.yml': 55 * MIN, 'stock.yml': 8 * MIN, 'canary.yml': 25 * MIN };
const MIN_WAIT = 8 * MIN;

export async function tick({ repo, token, runId }, now = Date.now()) {
  const gh = async (path, init = {}) => {
    const r = await fetch(`https://api.github.com/repos/${repo}/actions/${path}`, {
      ...init,
      headers: { Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28' },
      signal: AbortSignal.timeout(15000),
    });
    if (!r.ok) throw new Error(`GitHub ${r.status} ${path}: ${(await r.text()).slice(0, 200)}`);
    return r;
  };
  const dispatch = (f) => gh(`workflows/${f}/dispatches`, { method: 'POST', body: JSON.stringify({ ref: 'main' }) });

  const done = [];
  // كل مهمّة على حدة: عطل إحداها لا يوقف غيرها ولا يقطع السلسلة
  const results = await Promise.allSettled(Object.entries(EVERY).map(async ([f, every]) => {
    const { workflow_runs: runs } = await (await gh(`workflows/${f}/runs?per_page=5`)).json();
    // نسخة تعمل أو تنتظر ⇒ لا نطلب: الطلب الزائد يُلغي المنتظر بصمت
    if (runs.some((r) => r.status !== 'completed')) return;
    if (runs.length && now - Date.parse(runs[0].created_at) < every) return;
    await dispatch(f);
    done.push(f);
  }));
  console.log(done.length ? `✓ طُلب: ${done.join(' · ')}` : '✓ لا شيء مستحقّ');

  const me = await (await gh(`runs/${runId}`)).json();
  const chained = now - Date.parse(me.created_at) >= MIN_WAIT;
  if (chained) { await dispatch('tick.yml'); console.log('✓ طُلبت الدورة التالية'); }
  else console.log('::warning::لم تنتظر هذه الدورة — اضبط Wait timer = 10 لبيئة ticker من Settings › Environments');

  const bad = results.find((r) => r.status === 'rejected');
  if (bad) throw bad.reason;
  return { done, chained };
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { GITHUB_REPOSITORY: repo, GITHUB_TOKEN: token, GITHUB_RUN_ID: runId } = process.env;
  await tick({ repo, token, runId });
}
