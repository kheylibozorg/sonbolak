import { createFileRoute, Link } from "@tanstack/react-router";
import { useState, type ReactNode } from "react";
import { DeskShell } from "@/components/desk/shell";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { useLocale } from "@/lib/locale";
import { probeBtc } from "@/lib/server/functions";
import { fmtBarOpen, fmtPx } from "@/lib/utils";
import { indicatorLabel } from "@/lib/engine/types";

export const Route = createFileRoute("/audit")({
  component: Page,
});

type Tone = "ok" | "no" | "note";

function Card({
  n,
  title,
  tone,
  toneLabel,
  children,
}: {
  n: string;
  title: string;
  tone: Tone;
  toneLabel: string;
  children: ReactNode;
}) {
  return (
    <article className="rounded-lg border border-border bg-surface p-5 shadow-panel">
      <div className="flex flex-wrap items-center gap-2">
        <span className="font-mono text-xs text-subtle">{n}</span>
        <h2 className="font-display text-xl tracking-tight">{title}</h2>
        <Badge tone={tone === "ok" ? "long" : tone === "no" ? "short" : "warn"}>{toneLabel}</Badge>
      </div>
      <div className="mt-3 grid gap-3 text-sm leading-relaxed text-muted">{children}</div>
    </article>
  );
}

type Probe = Awaited<ReturnType<typeof probeBtc>>;

function ProbePanel({ fa }: { fa: boolean }) {
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [data, setData] = useState<Probe | null>(null);

  async function run() {
    setBusy(true);
    setErr(null);
    try {
      setData(await probeBtc());
    } catch (e) {
      setErr(e instanceof Error ? e.message : "probe failed");
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="grid gap-3">
      <div className="flex flex-wrap items-center gap-3">
        <Button type="button" onClick={run} disabled={busy}>
          {busy ? (fa ? "در حال اجرای موتور…" : "Running engines…") : fa ? "پروب زنده BTC 15m" : "Live BTC 15m probe"}
        </Button>
        {data ? (
          <span className="font-mono text-xs text-subtle" dir="ltr">
            {data.symbol} · {data.bars} bars · last {fmtBarOpen(data.lastBar)}
          </span>
        ) : null}
      </div>
      {err ? <p className="text-short">{err}</p> : null}
      {data ? (
        <div className="overflow-x-auto rounded-sm border border-border">
          <table className="w-full min-w-[520px] text-left text-sm" dir="ltr">
            <thead className="bg-bg-elev text-xs uppercase tracking-wide text-subtle">
              <tr>
                <th className="px-3 py-2 font-medium">Engine</th>
                <th className="px-3 py-2 font-medium">Fills</th>
                <th className="px-3 py-2 font-medium">Bias</th>
                <th className="px-3 py-2 font-medium">Armed</th>
                <th className="px-3 py-2 font-medium">Last fill</th>
              </tr>
            </thead>
            <tbody>
              {data.engines.map((e) => {
                const last = e.last[e.last.length - 1];
                return (
                  <tr key={e.name} className="border-t border-border">
                    <td className="px-3 py-2 text-fg">{indicatorLabel(e.name)}</td>
                    <td className="px-3 py-2 font-mono tabular">{e.count}</td>
                    <td className="px-3 py-2">{e.lastBias}</td>
                    <td className="px-3 py-2">{e.armed ?? "—"}</td>
                    <td className="px-3 py-2 text-xs">
                      {last
                        ? `${last.side} @ ${fmtPx(last.entry)} · ${fmtBarOpen(last.barTime)}`
                        : "—"}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      ) : (
        <p>
          {fa
            ? "کندل‌های بسته‌شدهٔ بیت‌کوین از بایننس/استر می‌آید و هر ۷ موتور روی همان سری (به‌همراه تایم‌فریم‌های بازنمونه‌گیری‌شده از جمله 20m/30m/80m/2h/5h/16h/3d/4d) اجرا می‌شود. اگر جدول پر شود، موتور عملیاتی است."
            : "Closed BTC perps candles from Binance/Aster (with resampled HTFs including 20m/30m/80m/2h/5h/16h/3d/4d), then all seven engines on the same series. A filled table means the engines are operational."}
        </p>
      )}
    </div>
  );
}

function Page() {
  const { locale } = useLocale();
  const fa = locale === "fa";

  return (
    <DeskShell>
      <h1 className="font-display text-3xl tracking-tight">{fa ? "ممیزی ربات" : "Bot audit"}</h1>
      <p className="mt-2 max-w-2xl text-sm text-muted">
        {fa
          ? "مقایسهٔ خط‌به‌خط ۷ موتور فعال با قوانین PineScript و راهنمای اختصاصی هر موتور و نحوهٔ اجرای لیمیت ربات."
          : "Line-by-line summary of the seven active PineScript engines and the bot's strict limit-only execution."}
      </p>

      <div className="mt-6 grid gap-4">
        <Card
          n="01"
          title={fa ? "قوانین اجرایی ربات" : "Execution contract"}
          tone="ok"
          toneLabel={fa ? "لیمیت بومی بدون قانون اضافه" : "Native limit · zero overrides"}
        >
          <p>
            {fa
              ? "همهٔ ۷ موتور فقط با سفارش لیمیت بومی خودشان وارد می‌شوند. ربات هیچ کف استاپ/تارگت، محدودیت TTL مصنوعی یا قانون اضافه‌ای تحمیل نمی‌کند."
              : "All 7 engines enter exclusively via their own native limit prices. The bot never injects extra SL/TP floors, artificial TTL caps, or synthetic overrides."}
          </p>
          <ul className="grid list-disc gap-1 ps-5">
            <li>
              {fa
                ? "هر تیک همهٔ کندل‌های ۵دقیقهٔ بسته‌شدهٔ بعد از ورود را به‌ترتیب زمانی می‌پیماید تا TP1، انتقال BE، استپ دوم تریلینگ، خروج زمانی، SL و TP2 دقیقاً به ترتیب رخداد واقعی ثبت شوند."
                : "Each tick walks every closed 5m bar chronologically from entry so TP1 partial closes, BE + fee buffers, step-2 trails, time-exits, SL, and TP2 execute in exact order."}
            </li>
            <li>
              {fa
                ? "پر شدن لیمیت، ابطال روی TP/TP1، گارد Front-Run (عن ورژن 6/7 در 2.0R/2.3R)، ابطال SL با کلوز برای range و رنجعلی_سنجاقک، گارد گپ اوپن، ابطال/آپدیت کندل‌به‌کندل و بازنمونه‌گیری تایم‌فریم‌های غیربومی (20m/30m/80m/2h/5h/16h/3d/4d) دقیقاً طبق فایل هر موتور انجام می‌شود."
                : "Limit fills, cancel-on-TP/TP1, front-run invalidation (Compression v6/v7 2.0R/2.3R), close-confirmed pre-fill SL cancel (range & رنجعلی_سنجاقک), open-gap guard, bar-by-bar refresh, and MTF resampling (20m/30m/80m/2h/5h/16h/3d/4d) match each engine's spec."}
            </li>
            <li>
              {fa
                ? "اگر SL و TP در یک کندل هر دو بخورند، قرارداد استاندارد لاب استاپ برنده است."
                : "If SL and TP both trade inside the same 5m bar, the stop wins conservatively."}
            </li>
          </ul>
        </Card>

        <Card
          n="02"
          title={fa ? "مشخصات هفت موتور فعال" : "Seven active engine specs"}
          tone="ok"
          toneLabel={fa ? "پورت وفادار ۱:۱" : "Strict 1:1 port"}
        >
          <ul className="grid list-disc gap-1 ps-5">
            <li>
              {fa
                ? "fractal limit 1.15R: تشخیص سوئیپ شکار استاپ MTF (30m/2h/4h، 1h/4h/1d، 4h/1d/3d) + ۱/۳ Shibu + Engulf، ورود ۰.۲۵ و استاپ ۲.۰ cATR، تارگت ۱.۱۵R و BE در +۰.۶۰R به +۰.۱۰R."
                : "fractal limit 1.15R: MTF stop-hunt sweep (30m/2h/4h, 1h/4h/1d, 4h/1d/3d) + 1/3 Shibu + Last-Node Engulf, 0.25/2.0 cATR, 1.15R TP, BE @ +0.60R to +0.10R."}
            </li>
            <li>
              {fa
                ? "ketex 1 و ketex 2: ketex 1 با فیلتر سه‌لایهٔ MTF (20m/80m/1d، 1h/4h/1d، 1d/4d)، ۷۲٪ FTC، ۵۰٪ خروج در ۱.۰R + BE (+۰.۰۸٪) -> ۲.۰R و ابطال با TP1 (۱۱ کندل). ketex 2 با پروفایل‌های ۵م/۱۵م (TP1 0.45R 60% -> BE +0.06% -> 2.0R) و ۱س/۴س (TP1 0.55R 58% -> BE +0.06% -> 2.0R)، اعتبار ۱۶ کندل."
                : "ketex 1 & ketex 2: ketex 1 3-layer MTF, 72% FTC, 50% @ 1.0R + BE (+0.08%) -> 2.0R (11b TTL). ketex 2 5m/15m Hybrid (TP1 0.45R 60% -> BE +0.06% -> 2.0R) and 1h/4h Balanced (TP1 0.55R 58% -> BE +0.06% -> 2.0R), 16b TTL."}
            </li>
            <li>
              {fa
                ? "range و رنجعلی_سنجاقک: range باکس فشرده با تارگت 1.5/1.6/1.75R، ابطال SL کلوز-کانفرم و خروج زمانی ۹۶/۴۸/۳۶/۲۴ کندل. رنجعلی_سنجاقک (T-REX Range Sweep Limit v2) ترکیب پیوت+رنج تطبیقی (۵م Strict ۲.۵R، ۱۵م Balanced ۲.۰R، ۱س Strict ۲.۰R، ۴س Balanced ۲.۵R)، سوئیپ 0.36×CATR، SL 0.75×CATR با ابطال کلوز-کانفرم، انقضا ۱۴ کندل و خروج زمانی ۹۶/۴۸/۳۶/۲۴ کندل."
                : "range & رنجعلی_سنجاقک: range compression box 1.5–1.75R, close-confirmed pre-fill SL, and 96/48/36/24-bar time-exit. رنجعلی_سنجاقک (T-REX Range Sweep Limit v2) adaptive Pivot+Range (5m Strict 2.5R, 15m Balanced 2.0R, 1h Strict 2.0R, 4h Balanced 2.5R), 0.36×CATR sweep limit, 0.75×CATR SL with close-confirmed invalidation, 14b expiry, and 96/48/36/24b time-exit."}
            </li>
            <li>
              {fa
                ? "عن ورژن 6 و عن ورژن 7: عن ورژن 6 در ۵م/۱۵م Sniper 90 (2.0R، BE +0.54R -> max(+0.25R, feeR+0.14R)، گارد فرار 2.0R) و ۱س/۴س Balanced Pro (1.9R، گارد 2.3R). عن ورژن 7 Sniper 90+ با Unclean Zero-Trigger، تعادل ATR/APR، هم‌جهتی 1H، پذیرش Q168، تارگت 2.0R و BE +0.55R."
                : "عن ورژن 6 & عن ورژن 7: Compression v6 (5m/15m 2.0R Sniper, 1h/4h 1.9R Balanced, BE @ +0.54R -> max(lock, feeR+0.14R)) and Compression v7 Sniper 90+ (Unclean ZT + ATR/APR + 1H align + Q168 acceptance, 2.0R, BE @ +0.55R -> max(+0.25R, feeR+0.14R))."}
            </li>
          </ul>
        </Card>

        <Card
          n="03"
          title={fa ? "عملیاتی هست؟" : "Is it operational?"}
          tone="ok"
          toneLabel={fa ? "کاغذی بله — زنده با کلید" : "Paper yes — live with keys"}
        >
          <p>
            {fa
              ? "بله. اسکنر روی کلوز بار، صف هوشمند لیمیت، ژورنال، آنالیز فیل‌ها، مسیر ۵دقیقه و کندل چارت (TP1/BE/2-Step Trail/Time-Stop)، و کرون به /api/tick یک حلقه کامل است. کاغذی بدون کلید با داده زنده پرپ کار می‌کند. زنده روی Hyperliquid / Lighter / Aster / OURBIT سفارش لیمیت و محافظ می‌فرستد."
              : "Yes. Closed-bar scanner, smart limit queue, journal, fill analysis, 5m + chart-TF exit management (TP1/BE/2-step trail/Time-Stop), and cron hitting /api/tick are a complete loop. Paper needs no keys and uses live perp data. Live submits limit + protective orders on Hyperliquid / Lighter / Aster / OURBIT."}
          </p>
          <ul className="grid list-disc gap-1 ps-5">
            <li>
              {fa
                ? "از دکمهٔ پایین برای پروب BTC 15m استفاده کن — اگر جدول پر شود، هر ۷ موتور فعال روی داده واقعی اجرا شده‌اند."
                : "Use the BTC 15m probe below — a filled table means all 7 active engines ran on live candles."}
            </li>
            <li>
              {fa ? (
                <>
                  پین اپراتور را از{" "}
                  <Link to="/venues" className="text-long underline-offset-2 hover:underline">
                    صرافی‌ها
                  </Link>{" "}
                  بگذار، وگرنه لینک میز همه تنظیمات را باز می‌گذارد.
                </>
              ) : (
                <>
                  Set the operator PIN on{" "}
                  <Link to="/venues" className="text-long underline-offset-2 hover:underline">
                    Venues
                  </Link>{" "}
                  or the desk URL can change settings.
                </>
              )}
            </li>
          </ul>
          <ProbePanel fa={fa} />
        </Card>

        <Card
          n="04"
          title={fa ? "TP، BE و ابطال بومی" : "TP, BE & Native Rules"}
          tone="ok"
          toneLabel={fa ? "بومی هر موتور" : "Per-engine native"}
        >
          <pre className="overflow-x-auto rounded-sm bg-bg-elev p-3 font-mono text-xs text-fg" dir="ltr">
            {`fractal limit 1.15R     1.15R · BE @ +0.60R -> +0.10R · MTF adaptive cATR
ketex 1                 TP1 +1.0R (50% -> BE +0.08%) · TP2 2.0R · cancel on TP1 · TTL 11b
ketex 2                 TP1 0.45R 60% (5m/15m) / 0.55R 58% (1h/4h) -> BE +0.06% -> 2.0R · TTL 16b
range                   1.50–1.75R · close-confirmed SL · Time-Exit (96/48/36/24b)
رنجعلی_سنجاقک           2.00–2.50R · Adaptive Pivot+Range · close-confirmed SL · Time-Exit (96/48/36/24b)
عن ورژن 6               1.90–2.00R · BE @ +0.54R -> max(0.24/0.25R, feeR+0.14R) · 2.0/2.3R runaway
عن ورژن 7               2.00R · Unclean ZT + Q168 · BE @ +0.55R -> max(0.25R, feeR+0.14R) · 2.0/2.3R runaway
same-bar SL+TP -> SL`}
          </pre>
        </Card>
      </div>
    </DeskShell>
  );
}
