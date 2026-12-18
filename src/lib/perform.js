// مين ينفّذ إيه: الدكتور بيعمل كشف بس، وباقي الإجراءات بيعملها مقدم الخدمة المتخصص
// (الأشعة بتعمل أشعة، والتحليل بيعمل تحليل، وهكذا). الخريطة دي هي المصدر الوحيد للحقيقة.

export const CATEGORY_PERFORMER = {
  Labs: ['lab'],
  Imaging: ['scan'],
  Drugs: ['pharmacy'],
  Surgery: ['hospital'],
  Physiotherapy: ['hospital', 'clinic'],
  Immunology: ['hospital', 'clinic'],
  'Outpatient clinics': ['clinic', 'hospital', 'doctor'],
};

// الخدمات اللي بتتعمل في جلسة/زيارة مستقلة عن الكشف (مش الكشف نفسه، ومش الأدوية لأن الصيدلية ليها شاشة صرف)
export const PERFORM_CATEGORIES = ['Labs', 'Imaging', 'Surgery', 'Physiotherapy', 'Immunology'];

export const performerTypesFor = (category) => CATEGORY_PERFORMER[category] || [];

export const isExamination = (category) => category === 'Outpatient clinics';

// مقدم الخدمة ده يقدر ينفّذ الخدمة دي؟
export const canPerform = (providerType, category) => performerTypesFor(category).includes(providerType);

// حالات الخدمة عند مقدم الخدمة: مطلوبة → اتستلمت → اتسلّمت
export const fulfilmentState = (row) => {
  if (!row) return 'requested';
  if (row.delivered_at) return 'delivered';
  if (row.received_at) return 'received';
  if (row.status === 'approved') return 'ready';
  if (row.status === 'rejected') return 'rejected';
  return 'awaiting_approval';
};

export const FULFILMENT_LABEL = {
  awaiting_approval: 'Waiting for approval',
  ready: 'Approved, ready to perform',
  received: 'Received by the provider',
  delivered: 'Delivered to the member',
  rejected: 'Rejected',
};

// الخدمات اللي بتظهر لمقدم خدمة من نوع معيّن
export const categoriesForProviderType = (providerType) =>
  Object.keys(CATEGORY_PERFORMER).filter((c) => PERFORM_CATEGORIES.includes(c) && canPerform(providerType, c));
