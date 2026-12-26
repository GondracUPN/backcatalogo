import { Range } from './analytics.service';

type Db = { query: (sql: string, params?: unknown[]) => Promise<any> };

const pct = (part: number, total: number) => (total > 0 ? +((part / total) * 100).toFixed(1) : null);
const change = (current: number, previous: number) => (previous > 0 ? +(((current - previous) / previous) * 100).toFixed(1) : current > 0 ? null : 0);

/** Productos del catálogo que pertenecen al vendedor (por el SKU de sus unidades). */
const MINE = `
  SELECT p.id, p.title, p.sku, p.status, p.stock, cp.slug, cp.is_published
    FROM products p
    LEFT JOIN catalog_public cp ON cp.product_id = p.id
   WHERE EXISTS (SELECT 1 FROM staged_products st WHERE st.sku = p.sku AND st.owner_user_id = $3::int)`;

/**
 * Visitas a los productos de un vendedor externo: cuántas tuvo cada producto en el periodo,
 * cuándo fue su última visita (sin límite de fechas) y de dónde llegaron los visitantes.
 *
 * La procedencia solo se registra en la página de entrada de cada visita. Se atribuye:
 * - a las sesiones que aceptaron analíticas, con la entrada de esa misma sesión;
 * - a las visitas anónimas, solo si entraron directamente a la página del producto
 *   (misma ruta, con menos de un minuto de diferencia).
 * Las demás quedan como «sin datos».
 */
export async function sellerTraffic(db: Db, range: Range, owner: number) {
  const params = [range.from, range.to, owner];
  const [items, previous, attribution] = await Promise.all([
    db.query(
      `WITH mine AS (${MINE}),
       ev AS (
         SELECT e.product_id,
                count(*) FILTER (WHERE e.event_type = 'view_product')::int AS views,
                count(DISTINCT e.session_id) FILTER (WHERE e.event_type = 'view_product')::int AS sessions,
                count(*) FILTER (WHERE e.event_type = 'click_whatsapp')::int AS whatsapp,
                count(*) FILTER (WHERE e.event_type = 'add_to_cart')::int AS add_to_cart
           FROM analytics_events e JOIN mine m ON m.id = e.product_id
          WHERE e.event_type IN ('view_product', 'click_whatsapp', 'add_to_cart')
            AND e.occurred_at >= $1 AND e.occurred_at < $2
          GROUP BY e.product_id
       )
       SELECT m.id, m.title, m.sku, m.status, m.stock, m.slug, COALESCE(m.is_published, false) AS is_published,
              COALESCE(ev.views, 0)::int AS views, COALESCE(ev.sessions, 0)::int AS sessions,
              COALESCE(ev.whatsapp, 0)::int AS whatsapp, COALESCE(ev.add_to_cart, 0)::int AS add_to_cart,
              (SELECT max(l.occurred_at) FROM analytics_events l WHERE l.product_id = m.id AND l.event_type = 'view_product') AS last_view
         FROM mine m LEFT JOIN ev ON ev.product_id = m.id
        ORDER BY views DESC, last_view DESC NULLS LAST, m.title`,
      params,
    ),
    db.query(
      `WITH mine AS (${MINE})
       SELECT count(*)::int AS views FROM analytics_events e JOIN mine m ON m.id = e.product_id
        WHERE e.event_type = 'view_product' AND e.occurred_at >= $1 AND e.occurred_at < $2`,
      [range.prevFrom, range.from, owner],
    ),
    db.query(
      `WITH mine AS (${MINE}),
       views AS (
         SELECT e.id, e.product_id, e.session_id, e.path, e.occurred_at
           FROM analytics_events e JOIN mine m ON m.id = e.product_id
          WHERE e.event_type = 'view_product' AND e.occurred_at >= $1 AND e.occurred_at < $2
       ),
       -- Dos ramas separadas (cada una con su índice parcial): entradas de las sesiones que vieron
       -- los productos y entradas anónimas directas a las páginas de esos productos.
       landings AS MATERIALIZED (
         SELECT l.session_id, l.path, l.occurred_at, l.source, l.referrer_host
           FROM analytics_events l
          WHERE l.event_type = 'page_view' AND l.source IS NOT NULL
            AND l.session_id IN (SELECT DISTINCT session_id FROM views WHERE session_id IS NOT NULL)
            AND l.occurred_at >= $1::timestamptz - interval '1 day' AND l.occurred_at < $2::timestamptz + interval '1 minute'
         UNION ALL
         SELECT l.session_id, l.path, l.occurred_at, l.source, l.referrer_host
           FROM analytics_events l
          WHERE l.event_type = 'page_view' AND l.source IS NOT NULL AND l.session_id IS NULL
            AND l.path IN (SELECT DISTINCT path FROM views WHERE session_id IS NULL)
            AND l.occurred_at >= $1::timestamptz - interval '1 minute' AND l.occurred_at < $2::timestamptz + interval '1 minute'
       ),
       sess AS (
         SELECT DISTINCT ON (session_id) session_id, source, referrer_host
           FROM landings WHERE session_id IS NOT NULL ORDER BY session_id, occurred_at
       ),
       anon AS (
         SELECT DISTINCT ON (v.id) v.id, l.source, l.referrer_host
           FROM views v JOIN landings l
             ON v.session_id IS NULL AND l.session_id IS NULL AND l.path = v.path
            AND l.occurred_at BETWEEN v.occurred_at - interval '1 minute' AND v.occurred_at + interval '1 minute'
          ORDER BY v.id, abs(EXTRACT(EPOCH FROM (l.occurred_at - v.occurred_at)))
       )
       SELECT v.product_id, COALESCE(s.source, a.source) AS source,
              COALESCE(s.referrer_host, a.referrer_host) AS referrer_host, count(*)::int AS views
         FROM views v
         LEFT JOIN sess s ON s.session_id = v.session_id
         LEFT JOIN anon a ON a.id = v.id
        GROUP BY 1, 2, 3`,
      params,
    ),
  ]);

  const bySource = new Map<string, number>();
  const byReferrer = new Map<string, number>();
  const topByProduct = new Map<string, Map<string, number>>();
  for (const row of attribution as Array<{ product_id: string; source: string | null; referrer_host: string | null; views: number }>) {
    const source = row.source || 'unknown';
    bySource.set(source, (bySource.get(source) || 0) + row.views);
    if (row.referrer_host && row.source && row.source !== 'direct') {
      byReferrer.set(row.referrer_host, (byReferrer.get(row.referrer_host) || 0) + row.views);
    }
    if (row.source) {
      const sources = topByProduct.get(row.product_id) || new Map<string, number>();
      sources.set(row.source, (sources.get(row.source) || 0) + row.views);
      topByProduct.set(row.product_id, sources);
    }
  }

  const rows = (items as any[]).map((row) => {
    const sources = topByProduct.get(row.id);
    const top = sources ? Array.from(sources.entries()).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))[0] : null;
    return { ...row, top_source: top ? top[0] : null };
  });
  const views = rows.reduce((total, row) => total + row.views, 0);
  const previousViews = Number(previous?.[0]?.views || 0);
  const attributed = Array.from(bySource.entries()).filter(([source]) => source !== 'unknown').reduce((total, [, n]) => total + n, 0);
  const lastView = rows.reduce<string | null>((latest, row) => (row.last_view && (!latest || new Date(row.last_view) > new Date(latest)) ? row.last_view : latest), null);

  return {
    totals: {
      views: { current: views, previous: previousViews, change: change(views, previousViews) },
      sessions: rows.reduce((total, row) => total + row.sessions, 0),
      interest: rows.reduce((total, row) => total + row.whatsapp + row.add_to_cart, 0),
      whatsapp: rows.reduce((total, row) => total + row.whatsapp, 0),
      addToCart: rows.reduce((total, row) => total + row.add_to_cart, 0),
      productsViewed: rows.filter((row) => row.views > 0).length,
      products: rows.length,
      lastView,
    },
    // Los totales cuentan todos los productos; la lista muestra los 300 más visitados.
    items: rows.slice(0, 300),
    sources: Array.from(bySource.entries())
      .map(([source, n]) => ({ source, views: n, share: pct(n, views) }))
      .sort((a, b) => b.views - a.views),
    referrers: Array.from(byReferrer.entries())
      .map(([referrer_host, n]) => ({ referrer_host, views: n }))
      .sort((a, b) => b.views - a.views)
      .slice(0, 20),
    attributedShare: pct(attributed, views),
  };
}
