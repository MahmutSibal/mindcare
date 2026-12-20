mod assistant;
mod clinical;
mod commands;
mod db;
mod error;
mod extras;
mod keystore;
mod recovery;
mod sync;
mod turn;

use std::path::{Path, PathBuf};
use std::sync::Mutex;

use rusqlite::Connection;
use tauri::Manager;

use crate::error::{AppError, AppResult};

pub struct AppState {
    pub conn: Mutex<Option<Connection>>,
    pub init_error: Mutex<Option<String>>,
    pub db_path: PathBuf,
}

/// Anahtarı yükler (ilk kurulumda üretir), veritabanını açar ve migration'ları uygular.
fn init_database(path: &Path) -> AppResult<Connection> {
    let key = match keystore::load_key()? {
        Some(k) => k,
        None if path.exists() => {
            // Veritabanı var ama anahtar yok: yeni anahtar üretmek veriyi kalıcı olarak
            // erişilemez kılar, bu yüzden burada duruyoruz.
            return Err(AppError::Key(
                "Şifreli veritabanı bulundu ancak anahtarı güvenli depoda yok. \
                 Veriler anahtar olmadan açılamaz. Yeni anahtar üretilmedi."
                    .into(),
            ));
        }
        None => keystore::create_key()?,
    };
    let mut conn = db::open_encrypted(path, &key)?;
    db::migrate(&mut conn)?;
    // Eski materyallerin dosya içeriği bir kez veritabanına alınır (eşitleme ve taşınabilirlik için).
    commands::backfill_material_data(&conn);
    Ok(conn)
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let builder = tauri::Builder::default();
    // Otomatik güncelleme yalnızca masaüstünde (Android'de güncellemeyi Play Store yapar).
    #[cfg(desktop)]
    let builder = builder
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(tauri_plugin_process::init());
    builder
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_dialog::init())
        .setup(|app| {
            let dir = app.path().app_data_dir()?;
            std::fs::create_dir_all(&dir)?;
            keystore::init(&dir);
            let db_path = dir.join("mindcare.db");
            let (conn, err) = match init_database(&db_path) {
                Ok(c) => (Some(c), None),
                Err(e) => (None, Some(e.to_string())),
            };
            app.manage(AppState {
                conn: Mutex::new(conn),
                init_error: Mutex::new(err),
                db_path,
            });
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            commands::app_status,
            commands::list_patients,
            commands::get_patient,
            commands::create_patient,
            commands::update_patient,
            commands::delete_patient,
            commands::record_patient_consent,
            commands::list_substances,
            commands::save_substance,
            commands::delete_substance,
            commands::save_drawing,
            commands::list_drawings,
            commands::get_drawing,
            commands::delete_drawing,
            commands::save_patient_file,
            commands::list_patient_files,
            commands::get_patient_file,
            commands::export_patient_file,
            commands::delete_patient_file,
            commands::ask_assistant,
            commands::check_assistant,
            commands::list_groups,
            commands::save_group,
            commands::delete_group,
            commands::list_group_members,
            commands::set_group_members,
            commands::list_group_sessions,
            commands::start_group_session,
            commands::save_group_session_note,
            commands::finish_group_session,
            commands::list_group_member_notes,
            commands::save_group_member_note,
            commands::list_sessions,
            commands::start_session,
            commands::finish_session,
            commands::update_session_duration,
            commands::cancel_session,
            commands::list_notes,
            commands::save_note,
            commands::get_session_note,
            commands::list_appointments,
            commands::create_appointment,
            commands::set_appointment_status,
            commands::delete_appointment,
            commands::list_materials,
            commands::delete_session_note,
            commands::delete_test_result,
            commands::delete_session,
            commands::create_material,
            commands::add_material_file,
            commands::add_material_file_b64,
            commands::set_material_topic,
            commands::set_test_topic,
            commands::begin_video_material,
            commands::append_video_part,
            commands::finish_video_material,
            commands::read_material_chunk,
            commands::get_patient_file_chunk,
            commands::save_patient_file_b64,
            commands::delete_material,
            commands::read_material,
            commands::open_material,
            commands::list_tests,
            commands::save_test,
            commands::delete_test,
            commands::save_test_result,
            commands::list_test_results,
            commands::list_homework,
            commands::create_homework,
            commands::review_homework,
            commands::mark_homework_delivered,
            commands::delete_homework,
            commands::generate_turn_servers,
            commands::get_settings,
            commands::set_setting,
            commands::backup_database,
            commands::restore_database,
            commands::get_recovery_key,
            commands::confirm_recovery_key,
            commands::unlock_with_recovery_key,
            commands::restore_with_recovery_key,
            sync::sync_status,
            sync::sync_enable,
            sync::sync_pairing_code,
            sync::sync_join,
            sync::sync_disable,
            sync::sync_credentials,
            sync::sync_prepare_push,
            sync::sync_commit_push,
            sync::sync_apply,
            extras::verify_app_pin,
            extras::set_app_pin,
            extras::clear_app_pin,
            extras::billing_summary,
            extras::list_ledger,
            extras::add_ledger_entry,
            extras::delete_ledger_entry,
            extras::set_patient_fee,
            extras::save_text_file,
            extras::export_patient_data,
            extras::start_recording,
            extras::append_recording_chunk,
            extras::finish_recording,
            extras::list_recordings,
            extras::get_recording_chunk,
            extras::delete_recording,
        ])
        .run(tauri::generate_context!())
        .expect("Mavi Ruh başlatılamadı");
}
