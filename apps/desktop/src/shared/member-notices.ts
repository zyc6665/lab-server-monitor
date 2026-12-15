export const memberNotices = {
  job: '连续两次未观测到你的 GPU 作业，请查看训练状态。',
  card: '连续三分钟有空闲候选卡，请确认调度分配。',
  promoted: '候补已转为正式预约，请核对剩余时段。',
  expiry30: 'GPU 预约将在 30 分钟内结束，请安排后续使用。',
  expiry10: 'GPU 预约将在 10 分钟内结束，请检查训练进度。',
  conflict: '检测到 GPU 预约与作业占用冲突，请在我的服务器中核对。',
};
export type MemberNotice = keyof typeof memberNotices;
