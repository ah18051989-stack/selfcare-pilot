import io

def rw(path, fn):
    s = io.open(path, encoding='utf-8').read()
    n = fn(s)
    assert n != s, 'no change in ' + path
    io.open(path, 'w', encoding='utf-8').write(n)

# شبكة المقدمين: حد أقصى 500 بدل تحميل الكل
def admin(s):
    s = s.replace("""    const providers = q.all(db, `SELECT * FROM providers ORDER BY active DESC, ${PROVIDER_ORDER}, name`);""",
                  """    const providers = q.all(db, `SELECT * FROM providers ORDER BY active DESC, ${PROVIDER_ORDER}, name LIMIT 500`);""", 1)
    s = s.replace("""    const parents = q.all(db, `SELECT * FROM providers WHERE active = 1 AND type IN (${PARENT_TYPES.map(() => '?').join(',')}) ORDER BY name`, ...PARENT_TYPES);""",
                  """    const parents = q.all(db, `SELECT * FROM providers WHERE active = 1 AND type IN (${PARENT_TYPES.map(() => '?').join(',')}) ORDER BY name LIMIT 500`, ...PARENT_TYPES);""", 1)
    s = s.replace("""    const services = q.all(db, 'SELECT * FROM services WHERE active = 1 ORDER BY category, name');
    const matrix""",
                  """    const services = q.all(db, 'SELECT * FROM services WHERE active = 1 ORDER BY category, name LIMIT 500');
    const matrix""", 1)
    return s
rw('src/routes/admin.js', admin)

# السداد: قائمة المقدمين بحد أقصى
def pay(s):
    s = s.replace("""  const providerOptions = () => q.all(db, `SELECT * FROM providers WHERE active = 1 ORDER BY name`);""",
                  """  const providerOptions = () => q.all(db, `SELECT * FROM providers WHERE active = 1 ORDER BY name LIMIT 500`);""", 1)
    return s
rw('src/routes/payments.js', pay)

# طلب المشترك: المقدمون بحد أقصى (الخدمات محدودة أصلاً)
def member(s):
    s = s.replace("""    const providers = q.all(db, `SELECT p.*, sp.name AS specialty_name FROM providers p LEFT JOIN specialties sp ON sp.id = p.specialty_id WHERE p.active = 1 ORDER BY""",
                  """    const providers = q.all(db, `SELECT p.*, sp.name AS specialty_name FROM providers p LEFT JOIN specialties sp ON sp.id = p.specialty_id WHERE p.active = 1 ORDER BY""", 1)
    return s
rw('src/routes/member.js', member)
print('caps ok')
