import { useEffect, useMemo, useState } from "react";
import { listeningHistory } from "../db/repo/productEventsRepo";
import { summarizeListening } from "../turn/listeningSummary";

function duration(ms: number) {
  return Math.floor(ms / 60000) + " 分 " + Math.floor(ms % 60000 / 1000) + " 秒";
}

function rate(count: number, total: number) {
  return total ? count + "/" + total + "（" + (count / total * 100).toFixed(1) + "%）" : "暂无数据";
}

export function ListeningSummaryPanel() {
  const [revision, refresh] = useState(0);
  const [history, setHistory] = useState<Awaited<ReturnType<typeof listeningHistory>> | null>(null);
  const [failed, setFailed] = useState(false);
  const [installDay, setInstallDay] = useState("");
  useEffect(() => {
    let cancelled = false;
    setFailed(false);
    setHistory(null);
    listeningHistory().then(rows => {
      if (!cancelled) setHistory(rows);
    }).catch(() => {
      if (!cancelled) setFailed(true);
    });
    return () => { cancelled = true; };
  }, [revision]);
  const s = useMemo(() => history && summarizeListening(history, Date.now(), installDay), [history, installDay]);
  const fourth = s?.fourth;
  const first = s?.firstPlayMs;
  const control = { background: "#202020", color: "white", border: "1px solid #555", padding: "5px 10px", borderRadius: 5 };

  return (
    <section style={{ maxWidth: 760, lineHeight: 1.8, fontVariantNumeric: "tabular-nums" }}>
      <button onClick={() => refresh(n => n + 1)} style={{ ...control, float: "right", cursor: "pointer" }}>刷新</button>
      <p style={{ marginTop: 0 }}>仅在本机统计，不会上传。你可以自愿手抄下方汇总。</p>
      {!s ? <p role="status">{failed ? "无法读取本地统计，请刷新重试。" : "正在读取…"}</p> : <>
        <label>开始安装日期　<input type="date" max={s.today} style={{ ...control, colorScheme: "dark" }}
          value={installDay || s.firstDay || ""} onChange={e => {
            if (e.target.value <= s.today) setInstallDay(e.target.value);
          }} /></label>
        <p style={{ color: "#bbb" }}>{s.firstDay ? "默认使用首次打开日期，请核对。" : "缺少首次打开记录，请填写实际安装日期。"}日期调整仅在本次查看时生效。</p>
        <section aria-label="可手抄汇总" style={{ padding: "1rem", background: "#202421", borderRadius: 8 }}>
          <strong>本地收听汇总 · 截至 {s.today}</strong>
          <div>首次打开至个人曲库开播　{first == null ? "暂无数据" :
            duration(first) + (first <= 300000 ? "（5 分钟内）" : "（超过 5 分钟）")}</div>
          <div>本自然周　{s.current.count} 个合格日 · {s.current.stable ? "已达标" : "观察中"}　上周　{s.previous.count} 个合格日{s.previous.stable && s.current.stable && " · 连续两周达标"}</div>
          <div>安装第 4 周　{fourth ? <>
            {fourth.days[0].day} 至 {fourth.days[6].day} · {fourth.count} 个合格日 · {
              !fourth.finished ? "观察期未满" : fourth.stable ? "达标" : "未达标或记录缺失"}
          </> : "待填写安装日期"}</div>
          <div>累计早跳率　{rate(s.early, s.eligible)} · 曲长未知 {s.unknownDuration} 次</div>
          <div>累计条件违背率　{rate(s.violations, s.known)} · 未知 {s.unknown} 次</div>
          <div>无法核实的播放记录　{s.missing} 条</div>
        </section>
        <p>第 22—28 天内，至少 3 天主动开播且当天有效播放满 20 分钟才达标。续播仅计时，周一为自然周起点。</p>
        {fourth?.days.map((d, i) => (
          <div key={d.day} style={{ display: "grid", gridTemplateColumns: "5em 8em 9em 1fr", borderBottom: "1px solid #333", padding: "4px 0" }}>
            <span>第 {22 + i} 天</span><span>{d.day}</span>
            <span>{d.day > s.today ? "尚未到达" : d.initiated ? "主动开播" : d.ms ? "仅续播" : "暂无记录"}</span>
            <span style={{ color: d.qualified ? "#91d497" : "#ccc" }}>{d.day <= s.today && duration(d.ms)}{d.qualified && " · 合格"}</span>
          </div>
        ))}
        <p style={{ color: "#bbb" }}>开播耗时仅供参考。安装失败、是否实际出声、是否接受指导及数据缺失由观察员另记。</p>
      </>}
    </section>
  );
}
