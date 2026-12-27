const HABIT_DATE_RE = /^\d{4}\.\d{2}\.\d{2}$/;
const HABIT_MONTH_RE = /^\d{4}\.\d{2}$/;

function isValidHabitDate(date) {
  if (typeof date !== 'string' || !HABIT_DATE_RE.test(date)) return false;
  const [yearStr, monthStr, dayStr] = date.split('.');
  const year = Number(yearStr);
  const month = Number(monthStr);
  const day = Number(dayStr);
  if (month < 1 || month > 12 || day < 1 || day > 31) return false;
  const d = new Date(Date.UTC(year, month - 1, day));
  return d.getUTCFullYear() === year && d.getUTCMonth() === month - 1 && d.getUTCDate() === day;
}

function isValidHabitMonth(month) {
  if (typeof month !== 'string' || !HABIT_MONTH_RE.test(month)) return false;
  const monthNum = Number(month.split('.')[1]);
  return monthNum >= 1 && monthNum <= 12;
}

function emptyHabits() {
  return {
    sleep: false,
    diet: false,
    exercise: false,
    goodDeed: false,
  };
}

function formatHabitRow(row) {
  if (!row) return emptyHabits();
  return {
    sleep: Boolean(row.sleep),
    diet: Boolean(row.diet),
    exercise: Boolean(row.exercise),
    goodDeed: Boolean(row.good_deed),
  };
}

function initHabitsTable(db) {
  db.prepare(`
    CREATE TABLE IF NOT EXISTS user_habits (
      user_id TEXT NOT NULL,
      habit_date TEXT NOT NULL,
      sleep INTEGER NOT NULL DEFAULT 0,
      diet INTEGER NOT NULL DEFAULT 0,
      exercise INTEGER NOT NULL DEFAULT 0,
      good_deed INTEGER NOT NULL DEFAULT 0,
      updated_at INTEGER NOT NULL,
      PRIMARY KEY (user_id, habit_date)
    )
  `).run();
}

function getHabitsByDate(db, userId, date) {
  const uid = String(userId || '').trim();
  if (!uid) return emptyHabits();
  if (!isValidHabitDate(date)) {
    const err = new Error('Invalid habit date format, expected YYYY.MM.DD');
    err.statusCode = 400;
    throw err;
  }
  const row = db.prepare(`
    SELECT sleep, diet, exercise, good_deed
    FROM user_habits
    WHERE user_id = ? AND habit_date = ?
  `).get(uid, date);
  return formatHabitRow(row);
}

function getHabitsByMonth(db, userId, month) {
  const uid = String(userId || '').trim();
  if (!uid) return {};
  if (!isValidHabitMonth(month)) {
    const err = new Error('Invalid habit month format, expected YYYY.MM');
    err.statusCode = 400;
    throw err;
  }
  const startDate = `${month}.01`;
  const endDate = `${month}.31`;
  const rows = db.prepare(`
    SELECT habit_date, sleep, diet, exercise, good_deed
    FROM user_habits
    WHERE user_id = ? AND habit_date >= ? AND habit_date <= ?
    ORDER BY habit_date ASC
  `).all(uid, startDate, endDate);
  const items = {};
  for (const row of rows) {
    items[row.habit_date] = formatHabitRow(row);
  }
  return items;
}

function upsertHabits(db, userId, date, habits) {
  const uid = String(userId || '').trim();
  if (!uid) {
    const err = new Error('Missing userId');
    err.statusCode = 400;
    throw err;
  }
  if (!isValidHabitDate(date)) {
    const err = new Error('Invalid habit date format, expected YYYY.MM.DD');
    err.statusCode = 400;
    throw err;
  }
  const normalized = {
    sleep: Boolean(habits?.sleep),
    diet: Boolean(habits?.diet),
    exercise: Boolean(habits?.exercise),
    goodDeed: Boolean(habits?.goodDeed),
  };
  const now = Date.now();
  db.prepare(`
    INSERT INTO user_habits (user_id, habit_date, sleep, diet, exercise, good_deed, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(user_id, habit_date) DO UPDATE SET
      sleep = excluded.sleep,
      diet = excluded.diet,
      exercise = excluded.exercise,
      good_deed = excluded.good_deed,
      updated_at = excluded.updated_at
  `).run(
    uid,
    date,
    normalized.sleep ? 1 : 0,
    normalized.diet ? 1 : 0,
    normalized.exercise ? 1 : 0,
    normalized.goodDeed ? 1 : 0,
    now,
  );
  return normalized;
}

module.exports = {
  initHabitsTable,
  isValidHabitDate,
  isValidHabitMonth,
  getHabitsByDate,
  getHabitsByMonth,
  upsertHabits,
};
