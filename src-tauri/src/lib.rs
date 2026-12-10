use base64::Engine;
use rand::Rng;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::Mutex;
use tauri::{Manager, State};

// Windows 原生「另存为」对话框（通过 comdlg32.dll，无需额外 crate）
#[cfg(windows)]
mod save_dialog {
    use std::ffi::{c_void, OsString};
    use std::os::windows::ffi::{OsStrExt, OsStringExt};

    #[repr(C)]
    struct OpenFileNameW {
        l_struct_size: u32,
        hwnd_owner: *mut c_void,
        h_instance: *mut c_void,
        lpstr_filter: *const u16,
        lpstr_custom_filter: *mut u16,
        n_max_cust_filter: u32,
        n_filter_index: u32,
        lpstr_file: *mut u16,
        n_max_file: u32,
        lpstr_file_title: *mut u16,
        n_max_file_title: u32,
        lpstr_initial_dir: *const u16,
        lpstr_title: *const u16,
        flags: u32,
        n_file_offset: u16,
        n_file_extension: u16,
        lpstr_def_ext: *const u16,
        l_cust_data: isize,
        lpfn_hook: *mut c_void,
        lp_template_name: *const u16,
        pv_reserved: *mut c_void,
        dw_reserved: u32,
        flags_ex: u32,
    }

    #[link(name = "comdlg32")]
    extern "system" {
        fn GetSaveFileNameW(ofn: *mut OpenFileNameW) -> i32;
    }

    // 文件夹选择对话框（SHBrowseForFolderW）
    #[repr(C)]
    struct BrowseInfoW {
        hwnd_owner: *mut c_void,
        pidl_root: *mut c_void,
        psz_display_name: *mut u16,
        lpsz_title: *const u16,
        ul_flags: u32,
        lpfn: *mut c_void,
        l_param: isize,
        i_image: i32,
    }
    #[link(name = "shell32")]
    extern "system" {
        fn SHBrowseForFolderW(bi: *mut BrowseInfoW) -> *mut c_void;
        fn SHGetPathFromIDListW(pidl: *const c_void, path: *mut u16) -> i32;
    }
    #[link(name = "ole32")]
    extern "system" {
        fn CoTaskMemFree(pv: *mut c_void);
    }

    fn to_wide(s: &str) -> Vec<u16> {
        std::ffi::OsStr::new(s).encode_wide().chain(Some(0)).collect()
    }

    /// 弹出文件夹选择对话框，返回所选目录路径；取消返回 None。
    pub fn pick_folder_dialog() -> Option<String> {
        const BIF_RETURNONLYFSDIRS: u32 = 0x0000_0001;
        const BIF_NEWDIALOGSTYLE: u32 = 0x0000_0040;
        const BIF_EDITBOX: u32 = 0x0000_0010;
        let mut display = vec![0u16; 260];
        let title = to_wide("选择日记存储文件夹");
        let mut bi = BrowseInfoW {
            hwnd_owner: std::ptr::null_mut(),
            pidl_root: std::ptr::null_mut(),
            psz_display_name: display.as_mut_ptr(),
            lpsz_title: title.as_ptr(),
            ul_flags: BIF_RETURNONLYFSDIRS | BIF_NEWDIALOGSTYLE | BIF_EDITBOX,
            lpfn: std::ptr::null_mut(),
            l_param: 0,
            i_image: 0,
        };
        let pidl = unsafe { SHBrowseForFolderW(&mut bi) };
        if pidl.is_null() {
            return None;
        }
        let mut path_buf = vec![0u16; 1024];
        let ok = unsafe { SHGetPathFromIDListW(pidl, path_buf.as_mut_ptr()) };
        unsafe { CoTaskMemFree(pidl) };
        if ok == 0 {
            return None;
        }
        let len = path_buf.iter().position(|&c| c == 0).unwrap_or(path_buf.len());
        Some(OsString::from_wide(&path_buf[..len]).to_string_lossy().into_owned())
    }

    /// 弹出另存为对话框。返回用户选择的完整文件路径；用户取消返回 None。
    pub fn pick_save_path(default_name: &str, filter_spec: &str, def_ext: &str) -> Option<String> {
        const OFN_EXPLORER: u32 = 0x0008_0000;
        const OFN_OVERWRITEPROMPT: u32 = 0x0000_0002;
        const OFN_HIDEREADONLY: u32 = 0x0000_0004;
        const OFN_PATHMUSTEXIST: u32 = 0x0000_0800;
        const OFN_NOCHANGEDIR: u32 = 0x0000_0008;

        // 文件名缓冲区，预填默认文件名
        let mut file_buf = to_wide(default_name);
        file_buf.resize(1024, 0);
        let filter = to_wide(filter_spec);
        let title = to_wide("选择导出位置");
        let defext = to_wide(def_ext);

        let mut ofn = OpenFileNameW {
            l_struct_size: std::mem::size_of::<OpenFileNameW>() as u32,
            hwnd_owner: std::ptr::null_mut(),
            h_instance: std::ptr::null_mut(),
            lpstr_filter: filter.as_ptr(),
            lpstr_custom_filter: std::ptr::null_mut(),
            n_max_cust_filter: 0,
            n_filter_index: 1,
            lpstr_file: file_buf.as_mut_ptr(),
            n_max_file: file_buf.len() as u32,
            lpstr_file_title: std::ptr::null_mut(),
            n_max_file_title: 0,
            lpstr_initial_dir: std::ptr::null(),
            lpstr_title: title.as_ptr(),
            flags: OFN_EXPLORER | OFN_OVERWRITEPROMPT | OFN_HIDEREADONLY | OFN_PATHMUSTEXIST | OFN_NOCHANGEDIR,
            n_file_offset: 0,
            n_file_extension: 0,
            lpstr_def_ext: defext.as_ptr(),
            l_cust_data: 0,
            lpfn_hook: std::ptr::null_mut(),
            lp_template_name: std::ptr::null(),
            pv_reserved: std::ptr::null_mut(),
            dw_reserved: 0,
            flags_ex: 0,
        };

        let ok = unsafe { GetSaveFileNameW(&mut ofn) };
        if ok == 0 {
            return None;
        }
        let len = file_buf.iter().position(|&c| c == 0).unwrap_or(file_buf.len());
        Some(OsString::from_wide(&file_buf[..len]).to_string_lossy().into_owned())
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct DiaryNode {
    id: String,
    title: String,
    parent_id: Option<String>,
    content: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Settings {
    theme: String,
    font_family: String,
    font_size: i32,
    line_height: f64,
    plain_view: bool,
}

impl Default for Settings {
    fn default() -> Self {
        Self {
            theme: "light".to_string(),
            font_family: "kaiti".to_string(),
            font_size: 18,
            line_height: 1.5,
            plain_view: false,
        }
    }
}

#[derive(Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct AppState {
    password_hash: Option<String>,
    nodes: Vec<DiaryNode>,
    settings: Settings,
    machine_id: Option<String>,
}

struct StateFile(Mutex<PathBuf>);

// 固定配置文件：记录用户自定义的数据文件路径（位置本身不随数据迁移）
fn config_path(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    let dir = app
        .path()
        .app_data_dir()
        .map_err(|e| format!("无法获取应用数据目录: {}", e))?;
    fs::create_dir_all(&dir).map_err(|e| format!("无法创建数据目录: {}", e))?;
    Ok(dir.join("storage-config.json"))
}

#[derive(Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct StorageConfig {
    state_path: Option<String>,
    #[serde(default)]
    is_new_machine: Option<bool>,
}

fn read_storage_config(app: &tauri::AppHandle) -> StorageConfig {
    let path = match config_path(app) {
        Ok(p) => p,
        Err(_) => return StorageConfig::default(),
    };
    if !path.exists() {
        return StorageConfig::default();
    }
    fs::read_to_string(&path)
        .ok()
        .and_then(|t| serde_json::from_str(&t).ok())
        .unwrap_or_default()
}

fn write_storage_config(app: &tauri::AppHandle, cfg: &StorageConfig) -> Result<(), String> {
    let path = config_path(app)?;
    fs::write(&path, serde_json::to_string_pretty(cfg).map_err(|e| e.to_string())?)
        .map_err(|e| format!("写入存储配置失败: {}", e))
}

// 解析实际数据文件位置：优先用配置里的自定义路径（若文件仍可达），否则用默认目录
fn state_path(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    let cfg = read_storage_config(app);
    if let Some(custom) = cfg.state_path {
        let p = PathBuf::from(&custom);
        // 自定义路径的父目录存在或可创建即视为有效
        if p.parent().map(|d| d.is_dir()).unwrap_or(false) {
            return Ok(p);
        }
    }
    let dir = app
        .path()
        .app_data_dir()
        .map_err(|e| format!("无法获取应用数据目录: {}", e))?;
    fs::create_dir_all(&dir).map_err(|e| format!("无法创建数据目录: {}", e))?;
    Ok(dir.join("diary-state.json"))
}

#[tauri::command]
fn load_state(state_file: State<StateFile>) -> Result<AppState, String> {
    let path = state_file.0.lock().map_err(|e| e.to_string())?.clone();
    if !path.exists() {
        return Ok(AppState::default());
    }
    let text = fs::read_to_string(&path).map_err(|e| e.to_string())?;
    serde_json::from_str(&text).map_err(|e| format!("数据文件损坏: {}", e))
}

#[tauri::command]
fn save_state(
    app: tauri::AppHandle,
    nodes: Vec<DiaryNode>,
    settings: Settings,
    state_file: State<StateFile>,
) -> Result<(), String> {
    let path = state_file.0.lock().map_err(|e| e.to_string())?.clone();
    let mut state: AppState = if path.exists() {
        let text = fs::read_to_string(&path).unwrap_or_default();
        serde_json::from_str(&text).unwrap_or_default()
    } else {
        AppState::default()
    };
    state.nodes = nodes;
    state.settings = settings;
    fs::write(&path, serde_json::to_string_pretty(&state).unwrap())
        .map_err(|e| e.to_string())?;
    let _ = app;
    Ok(())
}

fn digest(salt: &str, password: &str) -> String {
    let mut hasher = Sha256::new();
    hasher.update(format!("{}:{}", salt, password).as_bytes());
    format!("{:x}", hasher.finalize())
}

#[tauri::command]
fn has_password(state_file: State<StateFile>) -> Result<bool, String> {
    let path = state_file.0.lock().map_err(|e| e.to_string())?.clone();
    if !path.exists() {
        return Ok(false);
    }
    let text = fs::read_to_string(&path).unwrap_or_default();
    let state: AppState = serde_json::from_str(&text).unwrap_or_default();
    Ok(state.password_hash.is_some())
}

#[tauri::command]
fn set_password(password: String, state_file: State<StateFile>) -> Result<(), String> {
    if password.is_empty() {
        return Err("密码不能为空".to_string());
    }
    let path = state_file.0.lock().map_err(|e| e.to_string())?.clone();
    let mut state: AppState = if path.exists() {
        let text = fs::read_to_string(&path).unwrap_or_default();
        serde_json::from_str(&text).unwrap_or_default()
    } else {
        AppState::default()
    };
    let salt = format!("{:x}", rand::thread_rng().gen::<u64>());
    state.password_hash = Some(format!("{}${}", salt, digest(&salt, &password)));
    fs::write(
        &path,
        serde_json::to_string_pretty(&state).map_err(|e| e.to_string())?,
    )
    .map_err(|e| e.to_string())?;
    Ok(())
}

#[tauri::command]
fn verify_password(password: String, state_file: State<StateFile>) -> Result<bool, String> {
    let path = state_file.0.lock().map_err(|e| e.to_string())?.clone();
    if !path.exists() {
        return Ok(false);
    }
    let text = fs::read_to_string(&path).unwrap_or_default();
    let state: AppState = serde_json::from_str(&text).unwrap_or_default();
    match state.password_hash {
        Some(stored) => {
            let mut parts = stored.split('$');
            let salt = parts.next().unwrap_or("");
            let expected = parts.next().unwrap_or("");
            Ok(digest(salt, &password) == expected)
        }
        None => Ok(false),
    }
}

/* ---------- 新电脑检测 / 字体安装 / 密码重置 ---------- */

const STARTUP_FONTS: [&str; 2] = ["Xianzhou-Seal-ConverterHQ.ttf", "MarsFont-Regular.ttf"];

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct StartupCheck {
    is_new_machine: bool,
    fonts_installed: Vec<String>,
    missing_fonts: Vec<String>,
    password_reset: bool,
    message: String,
}

fn read_state(path: &Path) -> AppState {
    if !path.exists() {
        return AppState::default();
    }
    let text = fs::read_to_string(path).unwrap_or_default();
    serde_json::from_str(&text).unwrap_or_default()
}

fn write_state(path: &Path, state: &AppState) -> Result<(), String> {
    fs::write(path, serde_json::to_string_pretty(state).map_err(|e| e.to_string())?)
        .map_err(|e| e.to_string())
}

// 机器码：优先 Windows MachineGuid（注册表），失败时回退到 COMPUTERNAME+USERNAME
fn machine_id() -> String {
    if let Ok(out) = Command::new("reg")
        .args([
            "query",
            r"HKLM\SOFTWARE\Microsoft\Cryptography",
            "/v",
            "MachineGuid",
        ])
        .output()
    {
        let text = String::from_utf8_lossy(&out.stdout);
        for line in text.lines() {
            if line.to_lowercase().contains("machineguid") {
                if let Some(guid) = line.split_whitespace().last() {
                    return format!("guid:{}", guid);
                }
            }
        }
    }
    let host = std::env::var("COMPUTERNAME").unwrap_or_default();
    let user = std::env::var("USERNAME").unwrap_or_default();
    format!("host:{}:{}", host, user)
}

// 系统级字体目录 + 当前用户字体目录
fn font_search_dirs() -> Vec<PathBuf> {
    let mut dirs = Vec::new();
    dirs.push(PathBuf::from(r"C:\Windows\Fonts"));
    if let Ok(local) = std::env::var("LOCALAPPDATA") {
        dirs.push(Path::new(&local).join("Microsoft").join("Windows").join("Fonts"));
    }
    dirs
}

fn font_installed(name: &str) -> bool {
    font_search_dirs().iter().any(|d| d.join(name).is_file())
}

// 把字体装到「当前用户」字体目录并写 HKCU 注册表，避免需要管理员权限
fn install_font_for_user(src: &Path, name: &str) -> Result<(), String> {
    let local = std::env::var("LOCALAPPDATA")
        .map_err(|_| "无法获取 LOCALAPPDATA，不能安装字体".to_string())?;
    let target_dir = Path::new(&local).join("Microsoft").join("Windows").join("Fonts");
    fs::create_dir_all(&target_dir).map_err(|e| format!("创建字体目录失败: {}", e))?;
    let target = target_dir.join(name);
    fs::copy(src, &target).map_err(|e| format!("复制字体失败: {}", e))?;
    // 注册表登记字体名（去掉扩展名，连字符转空格）
    let face = name.trim_end_matches(".ttf").replace('-', " ");
    let target_str = target.to_string_lossy().to_string();
    let _ = Command::new("reg")
        .args([
            "add",
            r"HKCU\SOFTWARE\Microsoft\Windows NT\CurrentVersion\Fonts",
            "/v",
            &face,
            "/t",
            "REG_SZ",
            "/d",
            &target_str,
            "/f",
        ])
        .output();
    Ok(())
}

#[tauri::command]
fn check_startup(state_file: State<StateFile>) -> Result<StartupCheck, String> {
    let mid = machine_id();
    let path = state_file.0.lock().map_err(|e| e.to_string())?.clone();
    let mut state = read_state(&path);
    let old = state.machine_id.clone();

    // 首次运行：记录机器码为基准，不视为新电脑，不改密码
    if old.is_none() {
        state.machine_id = Some(mid);
        write_state(&path, &state)?;
        return Ok(StartupCheck {
            is_new_machine: false,
            fonts_installed: vec![],
            missing_fonts: vec![],
            password_reset: false,
            message: "首次运行".to_string(),
        });
    }

    // 同一台电脑：正常运行
    if old.as_deref() == Some(mid.as_str()) {
        return Ok(StartupCheck {
            is_new_machine: false,
            fonts_installed: vec![],
            missing_fonts: vec![],
            password_reset: false,
            message: "本机运行".to_string(),
        });
    }

    // 新电脑：检查并安装字体
    let exe_dir = std::env::current_exe()
        .ok()
        .and_then(|p| p.parent().map(|x| x.to_path_buf()))
        .unwrap_or_default();
    let font_src_dir = exe_dir.join("font");
    let mut installed = Vec::new();
    let mut missing = Vec::new();
    for name in STARTUP_FONTS.iter() {
        if font_installed(name) {
            installed.push((*name).to_string());
            continue;
        }
        let src = font_src_dir.join(name);
        if src.is_file() {
            match install_font_for_user(&src, name) {
                Ok(_) => installed.push((*name).to_string()),
                Err(e) => missing.push(format!("{}（安装失败：{}）", name, e)),
            }
        } else {
            missing.push((*name).to_string());
        }
    }

    // 字体齐全（原本已装或刚装好）→ 重置密码并更新机器码
    let password_reset = missing.is_empty();
    let message = if password_reset {
        state.password_hash = None;
        state.machine_id = Some(mid);
        write_state(&path, &state)?;
        "新电脑：字体就绪，密码已重置".to_string()
    } else {
        "新电脑：字体文件缺失".to_string()
    };

    Ok(StartupCheck {
        is_new_machine: true,
        fonts_installed: installed,
        missing_fonts: missing,
        password_reset,
        message,
    })
}

/* ---------- 存储位置管理 ---------- */

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct StorageInfo {
    current_path: String,
    current_dir: String,
    default_path: String,
    is_custom: bool,
    is_new_machine: bool,
    file_exists: bool,
    file_size: u64,
}

// 默认数据文件路径（不受自定义配置影响）
fn default_state_path(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    let dir = app
        .path()
        .app_data_dir()
        .map_err(|e| format!("无法获取应用数据目录: {}", e))?;
    fs::create_dir_all(&dir).map_err(|e| format!("无法创建数据目录: {}", e))?;
    Ok(dir.join("diary-state.json"))
}

#[tauri::command]
fn get_storage_info(
    app: tauri::AppHandle,
    state_file: State<StateFile>,
) -> Result<StorageInfo, String> {
    let current = state_file.0.lock().map_err(|e| e.to_string())?.clone();
    let default = default_state_path(&app)?;
    let cfg = read_storage_config(&app);
    let is_custom = cfg.state_path.is_some();
    Ok(StorageInfo {
        current_path: current.to_string_lossy().into_owned(),
        current_dir: current
            .parent()
            .map(|p| p.to_string_lossy().into_owned())
            .unwrap_or_default(),
        default_path: default.to_string_lossy().into_owned(),
        is_custom,
        is_new_machine: cfg.is_new_machine.unwrap_or(false),
        file_exists: current.is_file(),
        file_size: fs::metadata(&current).map(|m| m.len()).unwrap_or(0),
    })
}

// 弹出文件夹选择对话框
#[tauri::command]
fn pick_storage_folder() -> Result<Option<String>, String> {
    #[cfg(windows)]
    {
        Ok(save_dialog::pick_folder_dialog())
    }
    #[cfg(not(windows))]
    {
        Err("仅 Windows 支持文件夹选择".to_string())
    }
}

// 修改存储位置：把数据文件迁移到新目录，更新配置与运行时路径
#[tauri::command]
fn change_storage_location(
    app: tauri::AppHandle,
    new_dir: String,
    state_file: State<StateFile>,
) -> Result<String, String> {
    let dir = PathBuf::from(&new_dir);
    if dir.as_os_str().is_empty() {
        return Err("目标目录不能为空".to_string());
    }
    fs::create_dir_all(&dir).map_err(|e| format!("无法创建目标目录: {}", e))?;
    let target = dir.join("diary-state.json");

    let current = state_file.0.lock().map_err(|e| e.to_string())?.clone();
    if target == current {
        return Ok(current.to_string_lossy().into_owned());
    }
    // 若目标文件已存在且不是当前文件，为防数据丢失则拒绝覆盖
    if target.exists() {
        return Err(format!(
            "目标位置已存在 diary-state.json，为避免覆盖数据请先移除或换一个文件夹：{}",
            target.to_string_lossy()
        ));
    }

    // 迁移：复制当前数据文件到新位置（若当前文件不存在则创建空状态）
    let state = if current.is_file() {
        let text = fs::read_to_string(&current).map_err(|e| format!("读取当前数据失败: {}", e))?;
        serde_json::from_str::<AppState>(&text).unwrap_or_default()
    } else {
        AppState::default()
    };
    write_state(&target, &state)?;

    // 更新配置与运行时路径
    let mut cfg = read_storage_config(&app);
    cfg.state_path = Some(target.to_string_lossy().into_owned());
    cfg.is_new_machine = Some(false); // 用户主动设置，之后按本机处理
    write_storage_config(&app, &cfg)?;
    *state_file.0.lock().map_err(|e| e.to_string())? = target.clone();

    // 迁移成功后删除旧位置的数据文件（仅当旧文件在默认目录，避免误删用户其他文件）
    let default = default_state_path(&app)?;
    if current.is_file() && current == default && current != target {
        let _ = fs::remove_file(&current);
    }

    Ok(target.to_string_lossy().into_owned())
}

// 恢复默认存储位置
#[tauri::command]
fn reset_storage_location(
    app: tauri::AppHandle,
    state_file: State<StateFile>,
) -> Result<String, String> {
    let default = default_state_path(&app)?;
    let current = state_file.0.lock().map_err(|e| e.to_string())?.clone();
    if current != default && current.is_file() {
        if default.exists() {
            // 默认位置已有文件：备份后覆盖，避免丢失
            let stamp = std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap_or_default()
                .as_secs();
            let backup = default.with_extension(format!("json.bak-{}", stamp));
            let _ = fs::copy(&default, &backup);
        }
        let text = fs::read_to_string(&current).map_err(|e| format!("读取当前数据失败: {}", e))?;
        let state: AppState = serde_json::from_str(&text).unwrap_or_default();
        write_state(&default, &state)?;
        let _ = fs::remove_file(&current);
    }
    let mut cfg = read_storage_config(&app);
    cfg.state_path = None;
    write_storage_config(&app, &cfg)?;
    *state_file.0.lock().map_err(|e| e.to_string())? = default.clone();
    Ok(default.to_string_lossy().into_owned())
}

fn find_executable(names: &[&str]) -> Option<PathBuf> {
    let path_var = std::env::var("PATH").unwrap_or_default();
    for dir in path_var.split(';') {
        for name in names {
            let candidate = Path::new(dir).join(name);
            if candidate.is_file() {
                return Some(candidate);
            }
        }
    }
    let extra = [
        r"C:\texlive\2024\bin\windows",
        r"D:\LaTeX\CTEX\CTeX",
        r"C:\Program Files\MiKTeX\miktex\bin\x64",
        r"D:\LaTeX\texlive\2020\bin\win32",
    ];
    for dir in extra {
        for name in names {
            let candidate = Path::new(dir).join(name);
            if candidate.is_file() {
                return Some(candidate);
            }
        }
    }
    None
}

#[tauri::command]
fn compile_latex(code: String, app: tauri::AppHandle) -> Result<String, String> {
    let code = code.trim();
    if code.is_empty() {
        return Err("公式代码为空".to_string());
    }
    if code.contains("\\end{document}") || code.contains("\\documentclass") {
        return Err("公式中包含不允许的命令".to_string());
    }

    let dir = app
        .path()
        .app_data_dir()
        .map_err(|e| e.to_string())?
        .join("latex")
        .join(format!("f{}", rand::thread_rng().gen::<u64>()));
    fs::create_dir_all(&dir).map_err(|e| e.to_string())?;

    let tex = format!(
        "\\documentclass[12pt]{{standalone}}\n\
         \\usepackage{{amsmath,amssymb,amsfonts}}\n\
         \\begin{{document}}\n\
         $\\displaystyle {}$\n\
         \\end{{document}}\n",
        code
    );
    fs::write(dir.join("formula.tex"), tex).map_err(|e| e.to_string())?;

    let latex = find_executable(&["xelatex.exe", "pdflatex.exe", "lualatex.exe"])
        .ok_or_else(|| "未找到本地 LaTeX 编译器（xelatex/pdflatex）".to_string())?;

    let out = Command::new(&latex)
        .args([
            "-interaction=nonstopmode",
            "-halt-on-error",
            "-output-directory",
        ])
        .arg(&dir)
        .arg(dir.join("formula.tex"))
        .output()
        .map_err(|e| format!("启动 LaTeX 失败: {}", e))?;

    let pdf = dir.join("formula.pdf");
    if !out.status.success() || !pdf.exists() {
        let log = fs::read_to_string(dir.join("formula.log")).unwrap_or_default();
        let detail = latex_error_detail(&log, 6);
        let _ = fs::remove_dir_all(&dir);
        return Err(format!("LaTeX 编译失败：{}", detail));
    }

    let png = dir.join("formula.png");
    let converters = ["pdftocairo.exe", "pdftoppm.exe", "magick.exe", "gswin64c.exe"];
    let mut converted = false;
    if let Some(conv) = find_executable(&converters) {
        let name = conv.file_name().unwrap_or_default().to_string_lossy().to_lowercase();
        let result = if name.starts_with("pdftocairo") {
            Command::new(&conv)
                .args(["-png", "-r", "220", "-transp", "-singlefile"])
                .arg(&pdf)
                .arg(dir.join("formula"))
                .output()
        } else if name.starts_with("pdftoppm") {
            Command::new(&conv)
                .args(["-png", "-r", "220", "-singlefile"])
                .arg(&pdf)
                .arg(dir.join("formula"))
                .output()
        } else if name.starts_with("magick") {
            Command::new(&conv)
                .args(["-density", "220", "-background", "none"])
                .arg(&pdf)
                .arg(&png)
                .output()
        } else {
            Command::new(&conv)
                .args(["-sDEVICE=pngalpha", "-r220", "-o"])
                .arg(&png)
                .arg(&pdf)
                .output()
        };
        if let Ok(r) = result {
            converted = r.status.success() && (png.exists() || dir.join("formula.png").exists());
        }
    }
    if !converted {
        let _ = fs::remove_dir_all(&dir);
        return Err("LaTeX 已编译，但未找到 PDF 转图片工具（pdftocairo/pdftoppm）".to_string());
    }

    let bytes = fs::read(&png).map_err(|e| e.to_string())?;
    let data = base64::engine::general_purpose::STANDARD.encode(bytes);
    let _ = fs::remove_dir_all(&dir);
    Ok(format!("data:image/png;base64,{}", data))
}

fn safe_file_name(name: &str) -> String {
    let cleaned: String = name
        .chars()
        .map(|c| match c {
            '\\' | '/' | ':' | '*' | '?' | '"' | '<' | '>' | '|' => '_',
            _ => c,
        })
        .collect();
    let trimmed = cleaned.trim().trim_matches('.');
    if trimmed.is_empty() {
        "日记".to_string()
    } else {
        trimmed.chars().take(80).collect()
    }
}

/// 弹出系统另存为对话框，让用户自定义导出位置与文件名。取消返回 None。
#[tauri::command]
fn pick_export_path(title: String, format: String) -> Option<String> {
    pick_export_path_impl(&title, &format)
}

#[cfg(windows)]
fn pick_export_path_impl(title: &str, format: &str) -> Option<String> {
    let stamp = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs();
    let base = safe_file_name(title);
    let (default_name, filter_spec, def_ext) = if format == "md" {
        (
            format!("{}_{}.md", base, stamp),
            "Markdown 文件 (*.md)\0*.md\0所有文件 (*.*)\0*.*\0\0",
            "md",
        )
    } else {
        (
            format!("{}_{}.pdf", base, stamp),
            "PDF 文件 (*.pdf)\0*.pdf\0所有文件 (*.*)\0*.*\0\0",
            "pdf",
        )
    };
    save_dialog::pick_save_path(&default_name, filter_spec, def_ext)
}

#[cfg(not(windows))]
fn pick_export_path_impl(_title: &str, _format: &str) -> Option<String> {
    None
}

#[tauri::command]
fn export_diary(
    app: tauri::AppHandle,
    title: String,
    content: String,
    format: String,
    target_path: Option<String>,
) -> Result<String, String> {
    let stamp = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs();
    let base = safe_file_name(&title);
    let ext = if format == "md" { "md" } else { "pdf" };

    // 若用户通过另存为对话框指定了路径，用它；否则回退到默认的「文档/私密日记导出」
    let path = match target_path.map(|s| s.trim().to_string()).filter(|s| !s.is_empty()) {
        Some(p) => {
            let pb = PathBuf::from(p);
            if let Some(parent) = pb.parent() {
                if !parent.as_os_str().is_empty() {
                    fs::create_dir_all(parent).map_err(|e| format!("无法创建目标目录: {}", e))?;
                }
            }
            pb
        }
        None => {
            let docs = app
                .path()
                .document_dir()
                .or_else(|_| app.path().home_dir())
                .map_err(|e| format!("无法获取文档目录: {}", e))?;
            let out_dir = docs.join("私密日记导出");
            fs::create_dir_all(&out_dir).map_err(|e| format!("无法创建导出目录: {}", e))?;
            out_dir.join(format!("{}_{}.{}", base, stamp, ext))
        }
    };

    if format == "md" {
        fs::write(&path, &content).map_err(|e| format!("写入 Markdown 失败: {}", e))?;
        return Ok(path.to_string_lossy().to_string());
    }

    if format != "pdf" {
        return Err("不支持的导出格式".to_string());
    }

    // 在英文临时目录里编译，避免中文路径影响 LaTeX 工具链
    let data = app
        .path()
        .app_data_dir()
        .map_err(|e| format!("无法获取应用数据目录: {}", e))?;
    let tmp = data
        .join("latex")
        .join(format!("export{}", rand::thread_rng().gen::<u64>()));
    fs::create_dir_all(&tmp).map_err(|e| e.to_string())?;

    let tex = format!(
        "\\documentclass[12pt,a4paper]{{article}}\n\
         \\usepackage[UTF8]{{ctex}}\n\
         \\usepackage{{amsmath,amssymb,amsfonts}}\n\
         \\usepackage[normalem]{{ulem}}\n\
         \\usepackage{{geometry}}\n\
         \\geometry{{left=2.5cm,right=2.5cm,top=2cm,bottom=2cm}}\n\
         \\setlength{{\\parindent}}{{0pt}}\n\
         \\setlength{{\\parskip}}{{0.6em}}\n\
         \\begin{{document}}\n\
         \\section*{{{title}}}\n\
         {content}\n\
         \\end{{document}}\n",
        title = content_safe_tex(&title),
        content = content,
    );
    fs::write(tmp.join("diary.tex"), tex).map_err(|e| e.to_string())?;

    let latex = find_executable(&["xelatex.exe", "pdflatex.exe", "lualatex.exe"])
        .ok_or_else(|| "未找到本地 LaTeX 编译器（xelatex/pdflatex）".to_string())?;
    let out = Command::new(&latex)
        .args(["-interaction=nonstopmode", "-halt-on-error", "-output-directory"])
        .arg(&tmp)
        .arg(tmp.join("diary.tex"))
        .output()
        .map_err(|e| format!("启动 LaTeX 失败: {}", e))?;
    let pdf = tmp.join("diary.pdf");
    if !out.status.success() || !pdf.exists() {
        let log = fs::read_to_string(tmp.join("diary.log")).unwrap_or_default();
        let detail = latex_error_detail(&log, 8);
        let _ = fs::remove_dir_all(&tmp);
        return Err(format!("PDF 编译失败：{}", detail));
    }

    fs::copy(&pdf, &path).map_err(|e| format!("保存 PDF 失败: {}", e))?;
    let _ = fs::remove_dir_all(&tmp);
    Ok(path.to_string_lossy().to_string())
}

// 从 LaTeX 日志中提取真正的错误（以 ! 开头的行）及其后几行上下文。
// 之前只取日志末尾若干行，往往是内存统计，把真正的错误行截掉了。
fn latex_error_detail(log: &str, ctx: usize) -> String {
    let lines: Vec<&str> = log.lines().collect();
    let mut picked: Vec<String> = Vec::new();
    for (i, line) in lines.iter().enumerate() {
        if line.starts_with('!') {
            for l in lines.iter().skip(i).take(ctx + 1) {
                let t = l.trim_end();
                if t.is_empty() { break; }
                picked.push(t.to_string());
            }
            break;
        }
    }
    if picked.is_empty() {
        // 没有 ! 行时回退到末尾若干行，但去掉纯统计行
        picked = lines.iter().rev()
            .filter(|l| !l.contains("stack positions out of") && !l.contains("words of font info"))
            .take(ctx)
            .map(|l| l.to_string())
            .collect();
        picked.reverse();
    }
    picked.join("\n")
}

fn content_safe_tex(name: &str) -> String {
    // 用占位符分两轮替换，避免 \textbackslash{} 里的 {} 被后续规则二次转义
    const BS: &str = "\u{0}";
    const TI: &str = "\u{1}";
    name.replace('\\', BS)
        .replace('~', TI)
        .replace('{', "\\{")
        .replace('}', "\\}")
        .replace('$', "\\$")
        .replace('%', "\\%")
        .replace('&', "\\&")
        .replace('#', "\\#")
        .replace('_', "\\_")
        .replace(BS, "\\textbackslash{}")
        .replace(TI, "\\textasciitilde{}")
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .setup(|app| {
            let path = state_path(&app.handle())?;
            app.manage(StateFile(Mutex::new(path)));
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            load_state,
            save_state,
            has_password,
            set_password,
            verify_password,
            compile_latex,
            export_diary,
            pick_export_path,
            check_startup,
            get_storage_info,
            pick_storage_folder,
            change_storage_location,
            reset_storage_location
        ])
        .run(tauri::generate_context!())
        .expect("应用启动失败");
}
