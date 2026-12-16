/**
 * 签到领积分（credit）
 *
 * 上游接口（已实测，挂在业务主机根路径下，**不带** /v2、也不带 /plugin 前缀）：
 *   查询  POST {host}/billing/meter/checkin-status
 *   领取  POST {host}/billing/meter/daily-checkin
 *   鉴权  Authorization: Bearer <accessToken> + X-Domain
 *
 * 实测到的关键事实（2026-10 验证）：
 *   1. 领取成功：HTTP 200  {code:0, data:{credit, streak_days, is_streak_day}}
 *   2. 当天重复：HTTP 400  {code:10001, msg:"今天已签到，请明天再来"}
 *   3. checkin-status 里的 today_checked_in / streak_days **不可信**——领取成功后仍返回
 *      false / 0，它统计的是季节性活动（active / season / activity_name 那一组字段）。
 *      因此"今天是否已领"只能靠两条：本地记录 + 10001 这个错误码。
 */

const ALREADY_CLAIMED = 10001;

export class CheckinService {
  constructor({ store, billing, logger }) {
    this.store = store;
    this.billing = billing;
    this.logger = logger;
  }

  /** 只读查询。注意 today_checked_in 不可信，见文件头说明。 */
  async status(id) {
    const { httpStatus, body, text } = await this.billing.post(id, '/billing/meter/checkin-status');
    if (!body) return { ok: false, httpStatus, error: text.slice(0, 200) };
    const d = body.data || {};
    return {
      ok: body.code === 0,
      httpStatus,
      code: body.code,
      campaign: {
        active: !!d.active,
        season: d.season ?? 0,
        name: d.activity_name || '',
        theme: d.theme_name || '',
        startTime: d.start_time || '',
        endTime: d.end_time || '',
        buttonText: d.claim_button_text || '',
      },
      // 仅在活动开启时有意义，展示用，不做判断依据
      checkinDates: d.checkin_dates || null,
      weekProgress: d.week_progress || [],
    };
  }

  /**
   * 领取今日积分。
   * 返回 { ok, already, credit, streakDays, isStreakDay, code, msg }
   * already=true 表示今天已经领过了（上游 10001），不是失败。
   */
  async claim(id) {
    const acc = this.store.get(id);
    if (!acc) throw new Error('账号不存在');

    const { httpStatus, body, text } = await this.billing.post(id, '/billing/meter/daily-checkin');
    const code = body?.code;

    if (code === 0 && body?.data && body.data.credit !== undefined) {
      const credit = Number(body.data.credit) || 0;
      const streakDays = body.data.streak_days ?? null;
      const rec = this.store.markCheckin(id, { credit, streakDays });
      this.logger.info(`账号「${acc.label}」签到成功，+${credit} credit${streakDays !== null ? `，连签 ${streakDays} 天` : ''}`);
      return {
        ok: true,
        already: false,
        credit,
        streakDays: streakDays ?? rec.streakDays,
        isStreakDay: !!body.data.is_streak_day,
        httpStatus,
        requestId: body.requestId || '',
      };
    }

    if (code === ALREADY_CLAIMED) {
      this.store.markCheckinAlready(id);
      return {
        ok: true,
        already: true,
        credit: 0,
        streakDays: acc.streakDays ?? 0,
        isStreakDay: false,
        httpStatus,
        code,
        msg: body?.msg || '今天已签到',
      };
    }

    return {
      ok: false,
      already: false,
      credit: 0,
      streakDays: acc.streakDays ?? 0,
      isStreakDay: false,
      httpStatus,
      code: code ?? -1,
      msg: body?.msg || text.slice(0, 200) || `HTTP ${httpStatus}`,
    };
  }

  /** 遍历所有账号领取。串行，避免同时打上游；单个失败不影响其他。 */
  async claimAll() {
    const results = [];
    for (const a of this.store.all()) {
      if (a.status === 'expired' && !a.hasRefreshToken) {
        results.push({ id: a.id, label: a.label, ok: false, skipped: true, msg: '账号已失效且无 refreshToken，跳过' });
        continue;
      }
      try {
        const r = await this.claim(a.id);
        results.push({ id: a.id, label: a.label, ...r });
      } catch (e) {
        results.push({ id: a.id, label: a.label, ok: false, credit: 0, msg: e.message, relogin: e.code === 'AUTH_EXPIRED' });
      }
    }
    const total = results.reduce((s, r) => s + (r.credit || 0), 0);
    return { results, totalCredit: total, claimed: results.filter((r) => r.ok && !r.already).length };
  }
}
