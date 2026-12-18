// ===== نوع المشترك =====
// الموظف الأساسي هو صاحب الرقم الوظيفي، والتابعين (زوج/زوجة، ابن، أب/أم) بيتحسبوا على رقمه،
// والمتقاعد مشترك ليه وضعه في الوثيقة.
export const SUBSCRIBER_TYPES = ['employee', 'spouse', 'child', 'parent', 'retiree'];

export const SUBSCRIBER_LABEL_KEY = {
  employee: 'subscriber.employee',
  spouse: 'subscriber.spouse',
  child: 'subscriber.child',
  parent: 'subscriber.parent',
  retiree: 'subscriber.retiree',
};

// التابع لازم يكون له موظف أساسي؛ الموظف والمتقاعد لأ.
export const needsPrincipal = (type) => ['spouse', 'child', 'parent'].includes(type);

export const isSubscriberType = (value) => SUBSCRIBER_TYPES.includes(String(value || ''));

// تجميع الأعداد بنوع المشترك لعرضها في منصة صاحب الوثيقة
export function countByType(members) {
  const counts = Object.fromEntries(SUBSCRIBER_TYPES.map((t) => [t, 0]));
  for (const m of members) {
    const type = isSubscriberType(m.subscriber_type) ? m.subscriber_type : 'employee';
    counts[type] += 1;
  }
  return counts;
}
