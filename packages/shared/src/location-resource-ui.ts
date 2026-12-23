/**
 * Shared Japanese copy and canvas card for location resource modifiers.
 * docs/LOCATION_RESOURCE_V0.md §2.1 and §5. The privacy sentence is used verbatim.
 */
import { CANVAS_THEME, type CanvasUI, type Flow } from "./canvas-ui";
import { formatLocationMul } from "./location-resource";
import {
  acquireLocationResourceModifiers,
  getLocationResourceSession,
  resetLocationResourceSession,
  type LocationResourceSession,
  type LocationResourceStatus,
} from "./location-resource-runtime";

export const LOCATION_PRIVACY_NOTICE_JA =
  "現在地の利用は任意です。周辺の施設数を調べるため、緯度・経度を外部の地図サービス（Overpass API）に送信します。WRECKLINEには座標を保存しません。利用しなくても標準の資源量で遊べます。";

export const LOCATION_ACQUIRE_LABEL_JA = "現在地から資源傾向を取得";
export const LOCATION_RESET_LABEL_JA = "標準に戻す";
export const LOCATION_BUSY_LABEL_JA = "取得中…";

export function locationResourceStatusJa(status: LocationResourceStatus): string {
  switch (status) {
    case "idle":
      return "未取得のため、標準の資源量（1.00x）です。";
    case "locating":
      return "現在地を確認しています。座標は保存しません。";
    case "querying":
      return "周辺の傾向を集計しています。地名は取得しません。";
    case "ready":
      return "現在エリアの資源傾向を反映しています。";
    case "denied":
      return "位置情報の利用が許可されませんでした。標準の資源量で遊べます";
    case "unsupported":
      return "この環境では位置情報を使えません。標準の資源量で遊べます";
    case "timeout":
      return "取得が時間切れになりました。標準の資源量で遊べます";
    case "rate_limited":
      return "周辺データの問い合わせが混み合っています。標準の資源量で遊べます";
    case "network":
      return "周辺データを取得できませんでした。標準の資源量で遊べます";
  }
}

export function locationResourceBusy(status: LocationResourceStatus): boolean {
  return status === "locating" || status === "querying";
}

export function drawLocationResourceCard(
  ui: CanvasUI,
  f: Flow,
  opts: { idPrefix: string; onChange: () => void },
): void {
  const snap: LocationResourceSession = getLocationResourceSession();
  const busy = locationResourceBusy(snap.status);
  f.card(`${opts.idPrefix}:location`, (c) => {
    c.heading("現在エリアの資源傾向", { size: 14 });
    c.text(LOCATION_PRIVACY_NOTICE_JA, { size: 12, color: CANVAS_THEME.muted }).gap(6);
    c.text(locationResourceStatusJa(snap.status), { size: 12, color: snap.status === "ready" ? CANVAS_THEME.text : CANVAS_THEME.muted }).gap(4);
    if (snap.status === "ready") {
      const m = snap.modifiers;
      c.kv("傾向", m.tendency, { weight: 700 });
      c.kv("コンテナ", formatLocationMul(m.containerStockMul));
      c.kv("弾薬", formatLocationMul(m.ammoMul));
      c.kv("装甲パーツ", formatLocationMul(m.armorMul));
      c.kv("電力パーツ", formatLocationMul(m.powerMul));
      c.kv("ジャンク", formatLocationMul(m.junkMul));
      c.gap(6);
    }
    const acquire = () => {
      if (locationResourceBusy(getLocationResourceSession().status)) return;
      void acquireLocationResourceModifiers({ onProgress: () => opts.onChange() }).then(() => opts.onChange());
      opts.onChange();
    };
    const reset = () => {
      resetLocationResourceSession();
      opts.onChange();
    };
    if (snap.status === "ready") {
      c.buttons([
        { id: `${opts.idPrefix}:location:reset`, label: LOCATION_RESET_LABEL_JA, w: c.w, onActivate: reset },
      ]);
    } else {
      c.buttons([
        {
          id: `${opts.idPrefix}:location:acquire`,
          label: busy ? LOCATION_BUSY_LABEL_JA : LOCATION_ACQUIRE_LABEL_JA,
          w: c.w,
          disabled: busy,
          onActivate: acquire,
        },
      ]);
    }
  });
  void ui;
}
