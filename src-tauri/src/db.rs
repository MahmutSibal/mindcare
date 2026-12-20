//! SQLCipher ile şifrelenmiş yerel veritabanı: açma, migration ve yedekleme.

use std::path::Path;
use std::time::Duration;

use rusqlite::{Connection, backup::Backup};
use zeroize::Zeroizing;

use crate::error::{AppError, AppResult};

/// Sıralı şema değişiklikleri. Yeni değişiklik daima listenin sonuna eklenir;
/// mevcut adımlar asla düzenlenmez. Uygulanan son adım `PRAGMA user_version`
/// içinde tutulur.
const MIGRATIONS: &[&str] = &[
    // 1 — Temel şema
    r#"
    CREATE TABLE patients (
        id TEXT PRIMARY KEY,
        full_name TEXT NOT NULL,
        birth_date TEXT,
        phone TEXT,
        email TEXT,
        status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','passive')),
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        updated_at DATETIME
    );

    CREATE TABLE sessions (
        id TEXT PRIMARY KEY,
        patient_id TEXT NOT NULL,
        session_number INTEGER NOT NULL,
        session_date DATETIME NOT NULL,
        duration_seconds INTEGER DEFAULT 0,
        status TEXT NOT NULL DEFAULT 'planned'
            CHECK (status IN ('planned','in_progress','completed','cancelled')),
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        FOREIGN KEY (patient_id) REFERENCES patients(id) ON DELETE CASCADE,
        UNIQUE (patient_id, session_number)
    );
    CREATE INDEX idx_sessions_patient_date ON sessions(patient_id, session_date DESC);

    CREATE TABLE private_notes (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        note_content TEXT NOT NULL,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        updated_at DATETIME,
        FOREIGN KEY (session_id) REFERENCES sessions(id) ON DELETE CASCADE
    );
    CREATE INDEX idx_notes_session ON private_notes(session_id);

    CREATE TABLE materials (
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        category TEXT NOT NULL CHECK (category IN ('video','image','quote','test','document')),
        file_path TEXT NOT NULL,
        description TEXT,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE appointments (
        id TEXT PRIMARY KEY,
        patient_id TEXT NOT NULL,
        appointment_date DATETIME NOT NULL,
        duration_minutes INTEGER DEFAULT 50,
        status TEXT NOT NULL DEFAULT 'scheduled'
            CHECK (status IN ('scheduled','completed','cancelled','no_show')),
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        FOREIGN KEY (patient_id) REFERENCES patients(id) ON DELETE CASCADE
    );
    CREATE INDEX idx_appointments_date ON appointments(appointment_date);
    CREATE INDEX idx_appointments_patient ON appointments(patient_id, appointment_date);

    CREATE TABLE settings (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
    );
    "#,
    // 2 — Terapistin oluşturduğu testler ve danışan sonuçları.
    // Sonuç, gönderildiği andaki test tanımını da saklar; test sonradan düzenlense
    // veya silinse bile geçmiş sonuçlar okunabilir kalır.
    r#"
    CREATE TABLE tests (
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        instructions TEXT,
        definition_json TEXT NOT NULL,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        updated_at DATETIME
    );

    CREATE TABLE test_results (
        id TEXT PRIMARY KEY,
        patient_id TEXT NOT NULL,
        session_id TEXT,
        test_id TEXT,
        test_title TEXT NOT NULL,
        definition_json TEXT NOT NULL,
        answers_json TEXT NOT NULL,
        total_score INTEGER,
        completed_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        FOREIGN KEY (patient_id) REFERENCES patients(id) ON DELETE CASCADE,
        FOREIGN KEY (session_id) REFERENCES sessions(id) ON DELETE SET NULL
    );
    CREATE INDEX idx_test_results_patient ON test_results(patient_id, completed_at DESC);
    "#,
    // 3 — Ödevler. `delivered_at`: danışanın ekranına ulaştığı an (görüşme dışında
    // verilen ödevde boş kalır). Sonraki seansta terapist durumu ve notu günceller.
    r#"
    CREATE TABLE homework (
        id TEXT PRIMARY KEY,
        patient_id TEXT NOT NULL,
        session_id TEXT,
        title TEXT NOT NULL,
        description TEXT,
        due_date TEXT,
        status TEXT NOT NULL DEFAULT 'assigned'
            CHECK (status IN ('assigned','done','partial','not_done')),
        review_note TEXT,
        delivered_at DATETIME,
        reviewed_at DATETIME,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        FOREIGN KEY (patient_id) REFERENCES patients(id) ON DELETE CASCADE,
        FOREIGN KEY (session_id) REFERENCES sessions(id) ON DELETE SET NULL
    );
    CREATE INDEX idx_homework_patient ON homework(patient_id, created_at DESC);
    "#,
    // 4 — Klinik güvenlik: acil durumda aranacak kişi, terapistin risk notu ve danışanın
    // çevrim içi görüşme onamını en son verdiği an.
    r#"
    ALTER TABLE patients ADD COLUMN emergency_contact TEXT;
    ALTER TABLE patients ADD COLUMN emergency_phone TEXT;
    ALTER TABLE patients ADD COLUMN risk_note TEXT;
    ALTER TABLE patients ADD COLUMN consent_at DATETIME;
    "#,
    // 5 — Başvuru nedeni ile kullanılan ilaçlar ve maddeler (alkol, sigara vb.). `active` = 1:
    // hâlâ kullanılıyor; 0: bırakıldı/bitti (geçmiş olarak kalır).
    r#"
    ALTER TABLE patients ADD COLUMN intake_reason TEXT;

    CREATE TABLE patient_substances (
        id TEXT PRIMARY KEY,
        patient_id TEXT NOT NULL,
        kind TEXT NOT NULL CHECK (kind IN ('medication','substance')),
        name TEXT NOT NULL,
        dose TEXT,
        frequency TEXT,
        started_on TEXT,
        active INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0,1)),
        note TEXT,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        updated_at DATETIME,
        FOREIGN KEY (patient_id) REFERENCES patients(id) ON DELETE CASCADE
    );
    CREATE INDEX idx_substances_patient ON patient_substances(patient_id, active DESC, created_at DESC);
    "#,
    // 6 — Seans sırasında ortak tuvalde yapılan çizimler. Resim PNG'nin base64 metni olarak şifreli
    // veritabanında tutulur (ayrı dosya yok, yedeğe ve kurtarma anahtarına otomatik dahil).
    r#"
    CREATE TABLE drawings (
        id TEXT PRIMARY KEY,
        patient_id TEXT NOT NULL,
        session_id TEXT,
        title TEXT NOT NULL,
        prompt TEXT,
        png_base64 TEXT NOT NULL,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        FOREIGN KEY (patient_id) REFERENCES patients(id) ON DELETE CASCADE,
        FOREIGN KEY (session_id) REFERENCES sessions(id) ON DELETE SET NULL
    );
    CREATE INDEX idx_drawings_patient ON drawings(patient_id, created_at DESC);
    "#,
    // 7 — Danışanın görüşme sırasında terapiste gönderdiği dosyalar (fotoğraf, belge, ses...).
    // İçerik şifreli veritabanında BLOB olarak durur; yedeğe ve kurtarma anahtarına otomatik dahildir.
    r#"
    CREATE TABLE patient_files (
        id TEXT PRIMARY KEY,
        patient_id TEXT NOT NULL,
        session_id TEXT,
        name TEXT NOT NULL,
        mime TEXT NOT NULL,
        size INTEGER NOT NULL,
        data BLOB NOT NULL,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        FOREIGN KEY (patient_id) REFERENCES patients(id) ON DELETE CASCADE,
        FOREIGN KEY (session_id) REFERENCES sessions(id) ON DELETE SET NULL
    );
    CREATE INDEX idx_patient_files_patient ON patient_files(patient_id, created_at DESC);
    "#,
    // 8 — Grup terapileri: grup, üyeler, grup seansları ve (isteğe bağlı) üye başına seans notu.
    r#"
    CREATE TABLE therapy_groups (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        description TEXT,
        status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'passive')),
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );
    CREATE TABLE group_members (
        group_id TEXT NOT NULL,
        patient_id TEXT NOT NULL,
        added_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        PRIMARY KEY (group_id, patient_id),
        FOREIGN KEY (group_id) REFERENCES therapy_groups(id) ON DELETE CASCADE,
        FOREIGN KEY (patient_id) REFERENCES patients(id) ON DELETE CASCADE
    );
    CREATE TABLE group_sessions (
        id TEXT PRIMARY KEY,
        group_id TEXT NOT NULL,
        session_number INTEGER NOT NULL,
        started_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        ended_at DATETIME,
        note TEXT,
        FOREIGN KEY (group_id) REFERENCES therapy_groups(id) ON DELETE CASCADE
    );
    CREATE INDEX idx_group_sessions_group ON group_sessions(group_id, started_at DESC);
    CREATE TABLE group_member_notes (
        group_session_id TEXT NOT NULL,
        patient_id TEXT NOT NULL,
        note TEXT NOT NULL,
        updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        PRIMARY KEY (group_session_id, patient_id),
        FOREIGN KEY (group_session_id) REFERENCES group_sessions(id) ON DELETE CASCADE,
        FOREIGN KEY (patient_id) REFERENCES patients(id) ON DELETE CASCADE
    );
    "#,
    // 9 — Ücret takibi: danışan başına seans ücreti ve borç/ödeme defteri (tutarlar kuruş cinsinden).
    r#"
    ALTER TABLE patients ADD COLUMN session_fee_cents INTEGER;
    CREATE TABLE ledger (
        id TEXT PRIMARY KEY,
        patient_id TEXT NOT NULL,
        kind TEXT NOT NULL CHECK (kind IN ('charge','payment')),
        amount_cents INTEGER NOT NULL CHECK (amount_cents > 0),
        entry_date TEXT NOT NULL,
        note TEXT,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        FOREIGN KEY (patient_id) REFERENCES patients(id) ON DELETE CASCADE
    );
    CREATE INDEX idx_ledger_patient ON ledger(patient_id, entry_date DESC);
    "#,
    // 10 — Seans kayıtları (video + ortak çizim). Yalnızca danışanın görüşme sırasında verdiği onayla
    // oluşturulur; parçalar şifreli veritabanında BLOB olarak durur, yedeğe ve kurtarma anahtarına dahildir.
    r#"
    CREATE TABLE recordings (
        id TEXT PRIMARY KEY,
        patient_id TEXT NOT NULL,
        session_id TEXT,
        mime TEXT NOT NULL,
        duration_seconds INTEGER NOT NULL DEFAULT 0,
        consent_at TEXT,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        finished_at DATETIME,
        FOREIGN KEY (patient_id) REFERENCES patients(id) ON DELETE CASCADE,
        FOREIGN KEY (session_id) REFERENCES sessions(id) ON DELETE SET NULL
    );
    CREATE INDEX idx_recordings_patient ON recordings(patient_id, created_at DESC);
    CREATE TABLE recording_chunks (
        recording_id TEXT NOT NULL,
        seq INTEGER NOT NULL,
        data BLOB NOT NULL,
        PRIMARY KEY (recording_id, seq),
        FOREIGN KEY (recording_id) REFERENCES recordings(id) ON DELETE CASCADE
    );
    "#,
    // 11 — Cihazlar arası eşitleme: değişiklik günlüğü ve üst veri (tetikleyiciler sync.rs içinde kurulur).
    // `applying`: 1 iken tetikleyiciler susar (uzaktan gelen değişiklikler uygulanırken).
    r#"
    CREATE TABLE sync_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    INSERT INTO sync_meta (key, value) VALUES ('applying', '0');
    CREATE TABLE sync_log (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        tbl TEXT NOT NULL,
        pk TEXT NOT NULL,
        op TEXT NOT NULL CHECK (op IN ('u','d')),
        ts INTEGER NOT NULL,
        pushed INTEGER NOT NULL DEFAULT 0
    );
    CREATE INDEX idx_sync_log_pending ON sync_log(pushed, seq);
    "#,
    // 12 — Eşitleme: uzaktan uygulanan son değişikliğin zaman damgası (eski bir değişiklik yenisini ezmesin).
    r#"
    CREATE TABLE sync_state (
        tbl TEXT NOT NULL,
        pk TEXT NOT NULL,
        ts INTEGER NOT NULL,
        device TEXT NOT NULL,
        PRIMARY KEY (tbl, pk)
    );
    "#,
    // 13 — Danışana özel materyal ve testler. `patient_id` boşsa herkese ortak "genel kütüphane"dir;
    // doluysa yalnızca o danışanın profilinde görünür (danışan silinirse bunlar da silinir).
    r#"
    ALTER TABLE materials ADD COLUMN patient_id TEXT REFERENCES patients(id) ON DELETE CASCADE;
    ALTER TABLE tests ADD COLUMN patient_id TEXT REFERENCES patients(id) ON DELETE CASCADE;
    CREATE INDEX idx_materials_patient ON materials(patient_id);
    CREATE INDEX idx_tests_patient ON tests(patient_id);
    "#,
    // 14 — Materyal dosyasının kendisi şifreli veritabanında durur (görsel ve belgeler; en çok 25 MB).
    // Böylece materyaller telefon ↔ bilgisayar eşitlemesine girer ve telefonda dosya yolu gerekmez.
    // Videolar yol olarak kalır (çok büyük); `data` boş olan kayıtlar eskisi gibi dosya yolundan okunur.
    r#"
    ALTER TABLE materials ADD COLUMN data BLOB;
    "#,
    // 15 — Konu başlıkları: materyal ve testler isteğe bağlı bir başlık altında toplanır (boşsa "Başlıksız").
    r#"
    ALTER TABLE materials ADD COLUMN topic TEXT;
    ALTER TABLE tests ADD COLUMN topic TEXT;
    "#,
];

fn apply_key(conn: &Connection, key: &Zeroizing<String>) -> AppResult<()> {
    // Ham 256 bit anahtar (KDF atlanır; anahtar zaten rastgele üretildi).
    let pragma = Zeroizing::new(format!("PRAGMA key = \"x'{}'\";", key.as_str()));
    conn.execute_batch(&pragma)?;
    Ok(())
}

/// Anahtarla bağlantı açar ve anahtarın doğru olduğunu doğrular.
pub fn open_encrypted(path: &Path, key: &Zeroizing<String>) -> AppResult<Connection> {
    let conn = Connection::open(path)?;
    apply_key(&conn, key)?;
    // SQLCipher yanlış anahtarda ilk okumada "file is not a database" hatası verir.
    conn.query_row("SELECT count(*) FROM sqlite_master", [], |r| r.get::<_, i64>(0))
        .map_err(|_| {
            AppError::Key("Veritabanı bu anahtarla açılamadı (yanlış anahtar veya bozuk dosya).".into())
        })?;
    let version: String = conn.query_row("PRAGMA cipher_version", [], |r| r.get(0))
        .map_err(|_| AppError::Key("SQLCipher etkin değil.".into()))?;
    if version.is_empty() {
        return Err(AppError::Key("SQLCipher etkin değil.".into()));
    }
    conn.execute_batch(
        "PRAGMA foreign_keys = ON;
         PRAGMA journal_mode = WAL;
         PRAGMA synchronous = NORMAL;
         PRAGMA secure_delete = ON;",
    )?;
    conn.busy_timeout(Duration::from_secs(5))?;
    Ok(conn)
}

pub fn migrate(conn: &mut Connection) -> AppResult<()> {
    let current: i64 = conn.query_row("PRAGMA user_version", [], |r| r.get(0))?;
    let target = MIGRATIONS.len() as i64;
    if current > target {
        return Err(AppError::Invalid(
            "Veritabanı bu uygulama sürümünden daha yeni. Lütfen uygulamayı güncelleyin.".into(),
        ));
    }
    for (i, sql) in MIGRATIONS.iter().enumerate().skip(current as usize) {
        let tx = conn.transaction()?;
        tx.execute_batch(sql)?;
        tx.pragma_update(None, "user_version", (i + 1) as i64)?;
        tx.commit()?;
    }
    crate::sync::install(conn)?;
    Ok(())
}

/// Şifreli yedek: hedef dosya aynı anahtarla açılır, sayfalar SQLite yedekleme
/// API'siyle kopyalanır. Yedek hiçbir zaman şifresiz yazılmaz.
pub fn backup_to(conn: &Connection, dest: &Path, key: &Zeroizing<String>) -> AppResult<()> {
    if dest.exists() {
        std::fs::remove_file(dest)?;
    }
    let mut dst = Connection::open(dest)?;
    apply_key(&dst, key)?;
    {
        let b = Backup::new(conn, &mut dst)?;
        b.run_to_completion(256, Duration::from_millis(0), None)?;
    }
    // Yedeğin okunabildiğini doğrula.
    drop(dst);
    open_encrypted(dest, key)?;
    Ok(())
}

/// Yedekten geri yükleme. Önce yedek doğrulanır, ardından ana veritabanının
/// üzerine yazılır ve migration'lar çalıştırılır.
pub fn restore_from(conn: &mut Connection, src: &Path, key: &Zeroizing<String>) -> AppResult<()> {
    let src_conn = open_encrypted(src, key)?;
    let v: i64 = src_conn.query_row("PRAGMA user_version", [], |r| r.get(0))?;
    if v == 0 || v > MIGRATIONS.len() as i64 {
        return Err(AppError::Invalid("Seçilen dosya geçerli bir Mavi Ruh yedeği değil.".into()));
    }
    {
        let b = Backup::new(&src_conn, conn)?;
        b.run_to_completion(256, Duration::from_millis(0), None)?;
    }
    migrate(conn)?;
    Ok(())
}

/// Başka bir anahtarla (kurtarma anahtarı) şifrelenmiş yedeği `prepared` geçici dosyasına hazırlar.
/// Yedek bu anahtarla açılabilmeli ve geçerli bir Mavi Ruh yedeği olmalıdır; kopya migration'dan
/// geçirilip yeniden açılarak doğrulanır. Ana veritabanına dokunulmaz.
pub fn prepare_restore(src: &Path, prepared: &Path, key: &Zeroizing<String>) -> AppResult<()> {
    let src_conn = open_encrypted(src, key)
        .map_err(|_| AppError::Key("Bu kurtarma anahtarı seçilen yedeğe ait değil.".into()))?;
    let v: i64 = src_conn.query_row("PRAGMA user_version", [], |r| r.get(0))?;
    if v == 0 || v > MIGRATIONS.len() as i64 {
        return Err(AppError::Invalid("Seçilen dosya geçerli bir Mavi Ruh yedeği değil.".into()));
    }
    remove_with_sidecars(prepared)?;
    backup_to(&src_conn, prepared, key)?;
    drop(src_conn);
    let mut c = open_encrypted(prepared, key)?;
    migrate(&mut c)?;
    Ok(())
}

/// Hazırlanan dosyayı ana veritabanının yerine koyar. Ana veritabanının bağlantısı önceden
/// kapatılmış olmalıdır. Yer değiştirme başarısız olursa eski dosya yerine geri konur.
pub fn swap_in(prepared: &Path, db_path: &Path) -> AppResult<()> {
    let old = with_suffix(db_path, ".old");
    remove_with_sidecars(&old)?;
    if db_path.exists() {
        std::fs::rename(db_path, &old)?;
    }
    for ext in ["-wal", "-shm"] {
        let _ = std::fs::remove_file(with_suffix(db_path, ext));
    }
    if let Err(e) = std::fs::rename(prepared, db_path) {
        if old.exists() {
            let _ = std::fs::rename(&old, db_path);
        }
        return Err(e.into());
    }
    remove_with_sidecars(prepared)?;
    remove_with_sidecars(&old)?;
    Ok(())
}

/// Bir veritabanı dosyasını WAL/SHM yan dosyalarıyla birlikte siler (yoksa sessizce geçer).
pub fn remove_with_sidecars(path: &Path) -> AppResult<()> {
    for ext in ["", "-wal", "-shm"] {
        let p = with_suffix(path, ext);
        if p.exists() {
            std::fs::remove_file(p)?;
        }
    }
    Ok(())
}

pub fn with_suffix(path: &Path, suffix: &str) -> std::path::PathBuf {
    let mut s = path.as_os_str().to_owned();
    s.push(suffix);
    s.into()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn key(c: char) -> Zeroizing<String> {
        Zeroizing::new(std::iter::repeat_n(c, 64).collect())
    }

    fn tmp(name: &str) -> std::path::PathBuf {
        let d = std::env::temp_dir().join(format!("mindcare-test-{}-{name}", std::process::id()));
        let _ = std::fs::remove_file(&d);
        d
    }

    #[test]
    fn file_is_encrypted_and_wrong_key_fails() {
        let p = tmp("enc.db");
        {
            let mut c = open_encrypted(&p, &key('a')).unwrap();
            migrate(&mut c).unwrap();
            c.execute("INSERT INTO patients (id, full_name) VALUES ('1', 'Gizli Danışan')", []).unwrap();
        }
        let bytes = std::fs::read(&p).unwrap();
        assert!(!bytes.starts_with(b"SQLite format 3"), "dosya başlığı şifresiz");
        assert!(!bytes.windows(6).any(|w| w == b"Gizli "), "düz metin dosyada görünüyor");
        assert!(open_encrypted(&p, &key('b')).is_err(), "yanlış anahtar kabul edildi");
        let c = open_encrypted(&p, &key('a')).unwrap();
        let n: String = c.query_row("SELECT full_name FROM patients", [], |r| r.get(0)).unwrap();
        assert_eq!(n, "Gizli Danışan");
    }

    #[test]
    fn backup_is_encrypted_and_restores() {
        let (p, b) = (tmp("main.db"), tmp("backup.db"));
        let k = key('c');
        let mut c = open_encrypted(&p, &k).unwrap();
        migrate(&mut c).unwrap();
        c.execute("INSERT INTO patients (id, full_name) VALUES ('1', 'A')", []).unwrap();
        backup_to(&c, &b, &k).unwrap();
        assert!(!std::fs::read(&b).unwrap().starts_with(b"SQLite format 3"));
        assert!(open_encrypted(&b, &key('d')).is_err());
        c.execute("DELETE FROM patients", []).unwrap();
        restore_from(&mut c, &b, &k).unwrap();
        let n: i64 = c.query_row("SELECT count(*) FROM patients", [], |r| r.get(0)).unwrap();
        assert_eq!(n, 1);
    }

    /// Yeni bilgisayar senaryosu: yeni kurulum kendi anahtarıyla boş bir veritabanı açmıştır;
    /// eski bilgisayarın yedeği, eski anahtarın kurtarma biçimiyle geri yüklenir.
    #[test]
    fn restore_on_new_computer_with_recovery_key() {
        let (old_db, backup, new_db) = (tmp("old.db"), tmp("old-backup.mcbak"), tmp("new.db"));
        let prepared = with_suffix(&new_db, ".restore");
        let (old_key, new_key) = (key('1'), key('2'));
        {
            let mut c = open_encrypted(&old_db, &old_key).unwrap();
            migrate(&mut c).unwrap();
            c.execute("INSERT INTO patients (id, full_name) VALUES ('1', 'Eski Danışan')", []).unwrap();
            backup_to(&c, &backup, &old_key).unwrap();
        }
        {
            let mut c = open_encrypted(&new_db, &new_key).unwrap();
            migrate(&mut c).unwrap();
            c.execute("INSERT INTO patients (id, full_name) VALUES ('2', 'Yeni Kurulum')", []).unwrap();
        }

        // Kullanıcının elle yazdığı kurtarma anahtarı eski anahtara çözülür.
        let typed = crate::recovery::encode(&old_key).unwrap().to_lowercase();
        let recovered = crate::recovery::decode(&typed).unwrap();

        prepare_restore(&backup, &prepared, &recovered).unwrap();
        swap_in(&prepared, &new_db).unwrap();

        assert!(!prepared.exists(), "geçici dosya kaldı");
        assert!(!with_suffix(&new_db, ".old").exists(), "eski dosya kaldı");
        assert!(open_encrypted(&new_db, &new_key).is_err(), "eski yerel anahtar hâlâ açıyor");
        let c = open_encrypted(&new_db, &recovered).unwrap();
        let names: Vec<String> = c
            .prepare("SELECT full_name FROM patients").unwrap()
            .query_map([], |r| r.get(0)).unwrap()
            .collect::<Result<_, _>>().unwrap();
        assert_eq!(names, vec!["Eski Danışan".to_string()]);
    }

    #[test]
    fn wrong_recovery_key_leaves_database_untouched() {
        let (db_path, backup) = (tmp("keep.db"), tmp("keep-backup.mcbak"));
        let prepared = with_suffix(&db_path, ".restore");
        let k = key('3');
        {
            let mut c = open_encrypted(&db_path, &k).unwrap();
            migrate(&mut c).unwrap();
            c.execute("INSERT INTO patients (id, full_name) VALUES ('1', 'Korunan')", []).unwrap();
            backup_to(&c, &backup, &k).unwrap();
        }
        let before = std::fs::read(&db_path).unwrap();
        let err = prepare_restore(&backup, &prepared, &key('4')).unwrap_err();
        assert!(err.to_string().contains("ait değil"));
        assert!(!prepared.exists());
        assert_eq!(std::fs::read(&db_path).unwrap(), before, "ana veritabanı değişti");
    }

    /// Eski sürümden (şema 3) gelen veritabanı yükseltilince mevcut danışan korunur ve
    /// yeni klinik güvenlik alanları boş olarak eklenir.
    #[test]
    fn upgrade_adds_clinical_safety_fields_and_keeps_patients() {
        let p = tmp("upgrade.db");
        let mut c = open_encrypted(&p, &key('9')).unwrap();
        for (i, sql) in MIGRATIONS.iter().enumerate().take(3) {
            c.execute_batch(sql).unwrap();
            c.pragma_update(None, "user_version", (i + 1) as i64).unwrap();
        }
        c.execute("INSERT INTO patients (id, full_name) VALUES ('1', 'Eski Kayıt')", []).unwrap();
        migrate(&mut c).unwrap();
        c.execute(
            "UPDATE patients SET emergency_contact = 'Yakını', emergency_phone = '0500', risk_note = 'not',
                consent_at = CURRENT_TIMESTAMP WHERE id = '1'",
            [],
        ).unwrap();
        let (name, contact): (String, String) = c
            .query_row("SELECT full_name, emergency_contact FROM patients", [], |r| Ok((r.get(0)?, r.get(1)?)))
            .unwrap();
        assert_eq!((name.as_str(), contact.as_str()), ("Eski Kayıt", "Yakını"));
    }

    #[test]
    fn substances_are_constrained_and_follow_patient() {
        let p = tmp("subst.db");
        let mut c = open_encrypted(&p, &key('8')).unwrap();
        migrate(&mut c).unwrap();
        c.execute_batch(
            "INSERT INTO patients (id, full_name, intake_reason) VALUES ('p', 'X', 'Uyku sorunu');
             INSERT INTO patient_substances (id, patient_id, kind, name, dose) VALUES ('s1', 'p', 'medication', 'Sertralin', '50 mg');
             INSERT INTO patient_substances (id, patient_id, kind, name) VALUES ('s2', 'p', 'substance', 'Alkol');",
        ).unwrap();
        let active: i64 = c.query_row("SELECT active FROM patient_substances WHERE id = 's1'", [], |r| r.get(0)).unwrap();
        assert_eq!(active, 1, "varsayılan: kullanılıyor");
        assert!(c.execute("UPDATE patient_substances SET kind = 'baska'", []).is_err(), "tür kısıtı");
        assert!(c.execute("UPDATE patient_substances SET active = 2", []).is_err(), "durum kısıtı");
        c.execute("DELETE FROM patients WHERE id = 'p'", []).unwrap();
        let n: i64 = c.query_row("SELECT count(*) FROM patient_substances", [], |r| r.get(0)).unwrap();
        assert_eq!(n, 0, "danışanla birlikte silinir");
    }

    #[test]
    fn drawings_follow_patient_and_survive_session_deletion() {
        let p = tmp("drawings.db");
        let mut c = open_encrypted(&p, &key('7')).unwrap();
        migrate(&mut c).unwrap();
        c.execute_batch(
            "INSERT INTO patients (id, full_name) VALUES ('p', 'X');
             INSERT INTO sessions (id, patient_id, session_number, session_date) VALUES ('s', 'p', 1, '2026-01-01');
             INSERT INTO drawings (id, patient_id, session_id, title, png_base64) VALUES ('d', 'p', 's', 'Ev-ağaç-insan', 'iVBORw0KGgo=');",
        ).unwrap();
        c.execute("DELETE FROM sessions WHERE id = 's'", []).unwrap();
        let sid: Option<String> = c.query_row("SELECT session_id FROM drawings", [], |r| r.get(0)).unwrap();
        assert_eq!(sid, None, "seans silinince çizim kalır, bağı kopar");
        c.execute("DELETE FROM patients WHERE id = 'p'", []).unwrap();
        let n: i64 = c.query_row("SELECT count(*) FROM drawings", [], |r| r.get(0)).unwrap();
        assert_eq!(n, 0, "danışanla birlikte silinir");
    }

    #[test]
    fn patient_files_follow_patient_and_survive_session_deletion() {
        let p = tmp("pfiles.db");
        let mut c = open_encrypted(&p, &key('8')).unwrap();
        migrate(&mut c).unwrap();
        c.execute_batch(
            "INSERT INTO patients (id, full_name) VALUES ('p', 'X');
             INSERT INTO sessions (id, patient_id, session_number, session_date) VALUES ('s', 'p', 1, '2026-01-01');
             INSERT INTO patient_files (id, patient_id, session_id, name, mime, size, data) VALUES ('f', 'p', 's', 'a.pdf', 'application/pdf', 4, x'25504446');",
        ).unwrap();
        c.execute("DELETE FROM sessions WHERE id = 's'", []).unwrap();
        let (sid, data): (Option<String>, Vec<u8>) =
            c.query_row("SELECT session_id, data FROM patient_files", [], |r| Ok((r.get(0)?, r.get(1)?))).unwrap();
        assert_eq!(sid, None, "seans silinince dosya kalır, bağı kopar");
        assert_eq!(data, b"%PDF");
        c.execute("DELETE FROM patients WHERE id = 'p'", []).unwrap();
        let n: i64 = c.query_row("SELECT count(*) FROM patient_files", [], |r| r.get(0)).unwrap();
        assert_eq!(n, 0, "danışanla birlikte silinir");
    }

    #[test]
    fn groups_cascade_and_notes_follow_members() {
        let p = tmp("groups.db");
        let mut c = open_encrypted(&p, &key('9')).unwrap();
        migrate(&mut c).unwrap();
        c.execute_batch(
            "INSERT INTO patients (id, full_name) VALUES ('p1', 'A'), ('p2', 'B');
             INSERT INTO therapy_groups (id, name) VALUES ('g', 'Kaygı grubu');
             INSERT INTO group_members (group_id, patient_id) VALUES ('g', 'p1'), ('g', 'p2');
             INSERT INTO group_sessions (id, group_id, session_number) VALUES ('s', 'g', 1);
             INSERT INTO group_member_notes (group_session_id, patient_id, note) VALUES ('s', 'p1', 'iyi');",
        ).unwrap();
        assert!(c.execute("INSERT INTO group_members (group_id, patient_id) VALUES ('g', 'p1')", []).is_err(), "aynı üye iki kez eklenemez");
        assert!(c.execute("UPDATE therapy_groups SET status = 'x' WHERE id = 'g'", []).is_err());
        c.execute("DELETE FROM patients WHERE id = 'p1'", []).unwrap();
        let (m, n): (i64, i64) = c
            .query_row("SELECT (SELECT count(*) FROM group_members), (SELECT count(*) FROM group_member_notes)", [], |r| Ok((r.get(0)?, r.get(1)?)))
            .unwrap();
        assert_eq!((m, n), (1, 0), "danışan silinince üyeliği ve notu da gider, grup kalır");
        c.execute("DELETE FROM therapy_groups WHERE id = 'g'", []).unwrap();
        let k: i64 = c.query_row("SELECT (SELECT count(*) FROM group_sessions) + (SELECT count(*) FROM group_members)", [], |r| r.get(0)).unwrap();
        assert_eq!(k, 0);
    }

    #[test]
    fn homework_status_is_constrained_and_follows_patient() {
        let p = tmp("hw.db");
        let mut c = open_encrypted(&p, &key('f')).unwrap();
        migrate(&mut c).unwrap();
        c.execute_batch(
            "INSERT INTO patients (id, full_name) VALUES ('p', 'X');
             INSERT INTO homework (id, patient_id, title) VALUES ('h', 'p', 'Günlük tut');",
        ).unwrap();
        let status: String = c.query_row("SELECT status FROM homework", [], |r| r.get(0)).unwrap();
        assert_eq!(status, "assigned");
        assert!(c.execute("UPDATE homework SET status = 'bilinmeyen'", []).is_err());
        c.execute("DELETE FROM patients WHERE id = 'p'", []).unwrap();
        let n: i64 = c.query_row("SELECT count(*) FROM homework", [], |r| r.get(0)).unwrap();
        assert_eq!(n, 0);
    }

    #[test]
    fn patient_specific_materials_and_tests_follow_their_patient() {
        let p = tmp("owner.db");
        let mut c = open_encrypted(&p, &key('f')).unwrap();
        migrate(&mut c).unwrap();
        c.execute_batch(
            "INSERT INTO patients (id, full_name) VALUES ('mert', 'Mert'), ('ali', 'Ali');
             INSERT INTO materials (id, title, category, file_path, patient_id) VALUES
               ('m-genel', 'Genel', 'document', 'a.pdf', NULL),
               ('m-mert', 'Mert için', 'document', 'b.pdf', 'mert'),
               ('m-ali', 'Ali için', 'document', 'c.pdf', 'ali');
             INSERT INTO tests (id, title, definition_json, patient_id) VALUES
               ('t-genel', 'Genel', '{}', NULL),
               ('t-mert', 'Mert için', '{}', 'mert');",
        )
        .unwrap();
        let ids = |sql: &str| -> Vec<String> {
            let mut st = c.prepare(sql).unwrap();
            st.query_map([], |r| r.get(0)).unwrap().map(|x| x.unwrap()).collect()
        };
        assert_eq!(ids("SELECT id FROM materials WHERE patient_id = 'mert'"), ["m-mert"]);
        assert_eq!(ids("SELECT id FROM materials WHERE patient_id IS NULL"), ["m-genel"]);
        // Danışan silinince yalnızca ona özel olanlar gider; genel kütüphane ve başkalarınınkiler kalır.
        c.execute("DELETE FROM patients WHERE id = 'mert'", []).unwrap();
        assert_eq!(ids("SELECT id FROM materials ORDER BY id"), ["m-ali", "m-genel"]);
        assert_eq!(ids("SELECT id FROM tests"), ["t-genel"]);
        // Var olmayan danışana özel materyal eklenemez.
        assert!(c.execute("INSERT INTO materials (id, title, category, file_path, patient_id) VALUES ('x', 'x', 'document', 'x', 'yok')", []).is_err());
    }

    #[test]
    fn deleting_a_session_removes_its_note_and_detaches_the_rest() {
        let p = tmp("sessdel.db");
        let mut c = open_encrypted(&p, &key('g')).unwrap();
        migrate(&mut c).unwrap();
        c.execute_batch(
            "INSERT INTO patients (id, full_name) VALUES ('p', 'X');
             INSERT INTO sessions (id, patient_id, session_number, session_date) VALUES ('s1', 'p', 1, '2026-01-01'), ('s2', 'p', 2, '2026-01-08');
             INSERT INTO private_notes (id, session_id, note_content) VALUES ('n1', 's1', 'a'), ('n2', 's2', 'b');
             INSERT INTO test_results (id, patient_id, session_id, test_title, definition_json, answers_json) VALUES ('r1', 'p', 's1', 'T', '{}', '{}');
             INSERT INTO homework (id, patient_id, session_id, title) VALUES ('h1', 'p', 's1', 'Ödev');",
        )
        .unwrap();
        c.execute("DELETE FROM sessions WHERE id = 's1'", []).unwrap();
        let n: i64 = c.query_row("SELECT count(*) FROM private_notes", [], |r| r.get(0)).unwrap();
        assert_eq!(n, 1); // yalnızca s2'nin notu kaldı
        // Bağlı kayıtlar silinmez, seanssız kalır (kullanıcı isterse ayrıca silinir).
        let sid: Option<String> = c.query_row("SELECT session_id FROM test_results WHERE id = 'r1'", [], |r| r.get(0)).unwrap();
        assert!(sid.is_none());
        let sid: Option<String> = c.query_row("SELECT session_id FROM homework WHERE id = 'h1'", [], |r| r.get(0)).unwrap();
        assert!(sid.is_none());
    }

    #[test]
    fn material_chunks_reassemble_to_the_exact_file() {
        let p = tmp("chunk.db");
        let mut c = open_encrypted(&p, &key('h')).unwrap();
        migrate(&mut c).unwrap();
        // 0..255 tekrarlı 10 000 bayt: parça sınırlarının ve bayt tabanlı kesmenin doğruluğu görülür.
        let blob: Vec<u8> = (0..=255u8).cycle().take(10_000).collect();
        c.execute(
            "INSERT INTO materials (id, title, category, file_path, data) VALUES ('m', 'T', 'document', 'a.pdf', ?1)",
            [&blob],
        )
        .unwrap();
        let sql = crate::commands::MATERIAL_CHUNK_SQL;
        let mut got: Vec<u8> = Vec::new();
        let mut offset = 0i64;
        loop {
            let (total, part): (i64, Vec<u8>) = c
                .query_row(sql, rusqlite::params!["m", offset + 1, 4096i64], |r| Ok((r.get(1)?, r.get(2)?)))
                .unwrap();
            assert_eq!(total, 10_000);
            if part.is_empty() {
                break;
            }
            got.extend_from_slice(&part);
            offset += part.len() as i64;
            if offset >= total {
                break;
            }
        }
        assert_eq!(got, blob, "parçalar birleşince dosyanın aynısı çıkmalı");
        // Sınırın ötesi boş döner; içerik olmayan kayıtta toplam boş (yola düşülür).
        let (t, past): (i64, Vec<u8>) = c.query_row(sql, rusqlite::params!["m", 20_001i64, 100i64], |r| Ok((r.get(1)?, r.get(2)?))).unwrap();
        assert_eq!((t, past.len()), (10_000, 0));
        c.execute("INSERT INTO materials (id, title, category, file_path) VALUES ('v', 'V', 'video', 'x.mp4')", []).unwrap();
        let none: Option<i64> = c.query_row(sql, rusqlite::params!["v", 1i64, 10i64], |r| r.get(1)).unwrap();
        assert!(none.is_none());
    }

    #[test]
    fn foreign_keys_cascade() {
        let p = tmp("fk.db");
        let mut c = open_encrypted(&p, &key('e')).unwrap();
        migrate(&mut c).unwrap();
        c.execute_batch(
            "INSERT INTO patients (id, full_name) VALUES ('p', 'X');
             INSERT INTO sessions (id, patient_id, session_number, session_date) VALUES ('s', 'p', 1, '2026-01-01');
             INSERT INTO private_notes (id, session_id, note_content) VALUES ('n', 's', 'x');
             DELETE FROM patients WHERE id = 'p';",
        ).unwrap();
        let n: i64 = c.query_row("SELECT count(*) FROM private_notes", [], |r| r.get(0)).unwrap();
        assert_eq!(n, 0);
    }
}
