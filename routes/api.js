import { Router } from 'express';
import {
  db,
  kvGet,
  kvSet,
  getLocalDateKey,
  setItemDone,
  setAllItemsDone,
  completeOrder,
  completeOrdersBatch,
  deleteOrder,
  deleteOrdersBatch,
  addNotification,
  getNotifications,
  getAllUsers,
  updateUserRole,
  getAllMixLots,
  createShipperPickup,
  getShipperPickups,
  deleteShipperPickup
} from '../db.js';
import { syncOdoo, isOdooConfigured } from '../odoo.js';
import { authMiddleware } from './auth.js';

const r = Router();

r.use(authMiddleware);

// Danh sách đơn (đang làm + đã xong 60 ngày gần đây), kèm các món
r.get('/orders', (req, res) => {
  const since = Date.now() - 60 * 86400000;
  const orders = db.prepare(
    `SELECT * FROM orders
     WHERE status='open' OR (status='done' AND COALESCE(done_at, created_at) > ?)`
  ).all(since);
  const items = db.prepare('SELECT * FROM items WHERE order_id=? ORDER BY id');
  res.json(orders.map(o => ({ ...o, items: items.all(o.id) })));
});

r.get('/status', (req, res) => {
  res.json({
    enabled: isOdooConfigured(),
    ok_at: Number(kvGet('odoo_ok_at')) || 0,
    error: kvGet('odoo_error') || ''
  });
});

r.post('/sync', async (req, res) => {
  await syncOdoo();
  const error = kvGet('odoo_error') || '';
  res.json({ ok: !error, error });
});

// Tick / bỏ tick món, đổi mã lô: KHÔNG đổi trạng thái đơn
r.patch('/items/:id', (req, res) => {
  const id = Number(req.params.id), b = req.body || {};
  if (b.done !== undefined) setItemDone(id, !!b.done);
  if (b.lot !== undefined) db.prepare('UPDATE items SET lot=? WHERE id=?').run(String(b.lot), id);
  res.json({ ok: true });
});

r.post('/items/batch-lot', (req, res) => {
  const upd = db.prepare('UPDATE items SET lot=? WHERE id=?');
  const list = Array.isArray(req.body?.updates) ? req.body.updates : [];
  for (const u of list) upd.run(String(u.lot ?? ''), Number(u.id));
  res.json({ ok: true, count: list.length });
});

// Tick nhanh / bỏ tick tất cả sản phẩm của 1 đơn
r.post('/orders/:id/check-all', (req, res) => {
  const id = Number(req.params.id);
  const ord = db.prepare('SELECT id FROM orders WHERE id=?').get(id);
  if (!ord) return res.status(404).json({ ok: false, error: 'Không tìm thấy đơn hàng' });
  const done = req.body?.done !== undefined ? !!req.body.done : true;
  setAllItemsDone(id, done);
  res.json({ ok: true, done });
});

// Ưu tiên + ghi chú kho + hoàn tất đơn (chỉ ở đây đơn mới chuyển sang 'done')
r.patch('/orders/:id', (req, res) => {
  const id = Number(req.params.id), b = req.body || {};
  const ord = db.prepare('SELECT id FROM orders WHERE id=?').get(id);
  if (!ord) return res.status(404).json({ ok: false, error: 'Không tìm thấy đơn hàng' });

  if (b.priority !== undefined) db.prepare('UPDATE orders SET priority=? WHERE id=?').run(b.priority ? 1 : 0, id);

  let packerNoteResult = null;
  if (b.packer_note !== undefined) {
    const noteText = String(b.packer_note || '').trim();
    const byName = req.user ? req.user.display_name : '';
    const noteAt = noteText ? Date.now() : null;
    db.prepare('UPDATE orders SET packer_note=?, packer_note_by=?, packer_note_at=? WHERE id=?')
      .run(noteText, noteText ? byName : '', noteAt, id);
    packerNoteResult = { packer_note: noteText, packer_note_by: noteText ? byName : '', packer_note_at: noteAt };
  }

  if (b.status === 'done') {
    const userId = req.user ? req.user.id : null;
    const userName = req.user ? req.user.display_name : '';
    completeOrder(id, userId, userName);
  }
  res.json({ ok: true, ...(packerNoteResult || {}) });
});

// Hoàn tất hàng loạt nhiều đơn hàng cùng lúc (ghi nhận người đóng & done_at)
r.post('/orders/batch-complete', (req, res) => {
  const ids = Array.isArray(req.body?.ids) ? req.body.ids : [];
  if (!ids.length) {
    return res.status(400).json({ ok: false, error: 'Chưa chọn đơn hàng nào để hoàn tất' });
  }
  const userId = req.user ? req.user.id : null;
  const userName = req.user ? req.user.display_name : '';
  const result = completeOrdersBatch(ids, userId, userName);
  res.json({ ok: true, ...result });
});

// Xóa hàng loạt đơn hàng (chỉ dành cho tài khoản Admin)
r.post('/orders/batch-delete', (req, res) => {
  if (req.user?.role !== 'admin') {
    return res.status(403).json({ ok: false, error: 'Chỉ tài khoản admin mới có quyền xóa đơn hàng' });
  }
  const ids = Array.isArray(req.body?.ids) ? req.body.ids : [];
  if (!ids.length) {
    return res.status(400).json({ ok: false, error: 'Chưa chọn đơn hàng nào để xóa' });
  }
  const count = deleteOrdersBatch(ids);
  res.json({ ok: true, count });
});

// Xóa đơn hàng (chỉ dành cho tài khoản Admin)
r.delete('/orders/:id', (req, res) => {
  if (req.user?.role !== 'admin') {
    return res.status(403).json({ ok: false, error: 'Chỉ tài khoản admin mới có quyền xóa đơn hàng' });
  }
  const id = Number(req.params.id);
  const ord = db.prepare('SELECT id, label FROM orders WHERE id=?').get(id);
  if (!ord) return res.status(404).json({ ok: false, error: 'Không tìm thấy đơn hàng' });
  deleteOrder(id);
  res.json({ ok: true, message: `Đã xóa đơn ${ord.label}` });
});

// Quản lý nhắc nhở đơn chưa hoàn thành (ghim đầu + thông báo)
r.post('/orders/:id/remind', (req, res) => {
  const id = Number(req.params.id);
  const order = db.prepare('SELECT * FROM orders WHERE id=?').get(id);
  if (!order) return res.status(404).json({ ok: false, error: 'Không tìm thấy đơn hàng' });
  if (order.status === 'done') return res.status(400).json({ ok: false, error: 'Đơn hàng này đã hoàn tất' });

  const managerName = req.user?.display_name || 'Người quản lý';
  const cust = order.customer ? order.customer.trim() : (order.label || 'đơn hàng');
  const orderDate = new Date(order.created_at).toLocaleDateString('vi-VN');
  const message = `${managerName} đã nhắc nhở về đơn hàng của khách hàng ${cust} ngày ${orderDate}`;
  const now = Date.now();

  db.prepare('UPDATE orders SET reminded_at=?, reminded_by=? WHERE id=?').run(now, managerName, id);

  const notifId = addNotification({
    type: 'reminder',
    orderId: order.id,
    orderLabel: order.label,
    customer: order.customer,
    managerId: req.user?.id,
    managerName,
    message
  });

  res.json({ ok: true, message, notifId, reminded_at: now, reminded_by: managerName });
});

// Bỏ ghim nhắc nhở (dành cho Quản lý / Admin)
r.delete('/orders/:id/remind', (req, res) => {
  if (req.user?.role !== 'admin' && req.user?.role !== 'manager') {
    return res.status(403).json({ ok: false, error: 'Chỉ quản lý hoặc admin mới có quyền bỏ ghim nhắc nhở' });
  }
  const id = Number(req.params.id);
  db.prepare('UPDATE orders SET reminded_at=NULL, reminded_by=NULL WHERE id=?').run(id);
  res.json({ ok: true });
});

// Lấy danh sách thông báo
r.get('/notifications', (req, res) => {
  const since = Number(req.query.since) || 0;
  const list = getNotifications(since, 50);
  res.json(list);
});

// Lấy / lưu mã lô MIX 8 vị hàng ngày + lưu trữ lịch sử các ngày cũ
r.get('/mix-lots', (req, res) => {
  res.json({ ok: true, today: getLocalDateKey(), history: getAllMixLots() });
});

r.get('/mix-lot', (req, res) => {
  const today = getLocalDateKey();
  const explicitDate = req.query.date ? String(req.query.date).slice(0, 10) : '';
  const dateKey = explicitDate || today;
  const exactRaw = kvGet('mix_lot_' + dateKey);
  const data = explicitDate ? (exactRaw || '') : (exactRaw || kvGet('mix_lot_latest') || '');
  let parsed = {};
  try { parsed = JSON.parse(data); } catch {}
  res.json({
    ok: true,
    date: dateKey,
    today,
    exact: !!exactRaw,
    lots: parsed,
    history: getAllMixLots()
  });
});

r.post('/mix-lot', (req, res) => {
  const today = getLocalDateKey();
  const dateKey = req.body?.date ? String(req.body.date).slice(0, 10) : today;
  const lots = req.body?.lots || {};
  const str = JSON.stringify(lots);
  kvSet('mix_lot_' + dateKey, str);
  if (dateKey >= today || !kvGet('mix_lot_latest')) {
    kvSet('mix_lot_latest', str);
  }
  res.json({ ok: true, date: dateKey, lots, history: getAllMixLots() });
});

// ================= SHIPPER LẤY HÀNG TRONG NGÀY (NHIỀU ĐỢT) =================
r.get('/pickups', (req, res) => {
  const dateKey = req.query.date ? String(req.query.date).slice(0, 10) : null;
  res.json({
    ok: true,
    today: getLocalDateKey(),
    pickups: getShipperPickups(dateKey)
  });
});

r.post('/pickups', (req, res) => {
  const b = req.body || {};
  const pickupDate = b.date ? String(b.date).slice(0, 10) : getLocalDateKey();
  const channel = String(b.channel || 'all');
  const note = String(b.note || '').trim();
  const orderIds = Array.isArray(b.orderIds) ? b.orderIds : [];

  try {
    const pickup = createShipperPickup({
      pickupDate,
      channel,
      note,
      orderIds,
      userId: req.user?.id,
      userName: req.user?.display_name || ''
    });
    res.json({ ok: true, pickup });
  } catch (err) {
    res.status(400).json({ ok: false, error: err.message || 'Không thể lưu đợt shipper lấy hàng' });
  }
});

r.delete('/pickups/:id', (req, res) => {
  if (req.user?.role !== 'admin') {
    return res.status(403).json({ ok: false, error: 'Chỉ tài khoản admin mới có quyền xóa lịch sử lấy hàng' });
  }
  const ok = deleteShipperPickup(req.params.id);
  if (!ok) return res.status(404).json({ ok: false, error: 'Không tìm thấy đợt lấy hàng' });
  res.json({ ok: true });
});

// ================= ADMIN: QUẢN LÝ NGƯỜI DÙNG & PHÂN QUYỀN =================
r.get('/users', (req, res) => {
  if (req.user?.role !== 'admin') {
    return res.status(403).json({ ok: false, error: 'Chỉ tài khoản admin mới có quyền xem danh sách người dùng' });
  }
  res.json({ ok: true, users: getAllUsers() });
});

r.patch('/users/:id/role', (req, res) => {
  if (req.user?.role !== 'admin') {
    return res.status(403).json({ ok: false, error: 'Chỉ tài khoản admin mới có quyền phân quyền người dùng' });
  }
  const id = Number(req.params.id);
  const { role } = req.body || {};
  if (role !== 'manager' && role !== 'packer') {
    return res.status(400).json({ ok: false, error: 'Vai trò chỉ có thể là Quản lý (manager) hoặc Đóng hàng (packer)' });
  }
  try {
    const updated = updateUserRole(id, role);
    res.json({ ok: true, user: updated });
  } catch (err) {
    res.status(400).json({ ok: false, error: err.message });
  }
});

export default r;
