//! Android JNI boundary. No keys, SQL handles or crypto receipts are exposed to JS.
pub fn schema_fingerprint() -> String {
    hex::encode(desktop_link_protocol::schema_fingerprint())
}

#[cfg(target_os = "android")]
mod native {
    use desktop_link_core::phone::{Action, Phone};
    use jni::{
        objects::{JByteArray, JClass, JString},
        sys::{jbyteArray, jlong, jstring},
        JNIEnv,
    };
    use std::{
        collections::HashMap,
        path::Path,
        sync::{
            atomic::{AtomicI64, Ordering},
            Arc, LazyLock, Mutex,
        },
    };
    use zeroize::Zeroizing;
    static RUNTIME: LazyLock<tokio::runtime::Runtime> = LazyLock::new(|| {
        tokio::runtime::Builder::new_multi_thread()
            .worker_threads(2)
            .enable_all()
            .build()
            .expect("native runtime")
    });
    static PHONES: LazyLock<Mutex<HashMap<i64, Arc<Phone>>>> =
        LazyLock::new(|| Mutex::new(HashMap::new()));
    static NEXT: AtomicI64 = AtomicI64::new(1);
    fn phone(handle: i64) -> anyhow::Result<Arc<Phone>> {
        PHONES
            .lock()
            .unwrap()
            .get(&handle)
            .cloned()
            .ok_or_else(|| anyhow::anyhow!("native owner closed"))
    }
    fn fail(env: &mut JNIEnv, error: &anyhow::Error) {
        let code = error
            .chain()
            .find_map(|cause| match cause.to_string().as_str() {
                "session changed; refresh before confirming" => Some("SESSION_CHANGED"),
                "session lease required" | "lease required" => Some("LEASE_REQUIRED"),
                "offline" => Some("OFFLINE"),
                "model must be confirmed" | "model confirmation is stale" => {
                    Some("MODEL_CONFIRMATION_REQUIRED")
                }
                "stale approval" | "stale question" => Some("CONTROL_CHANGED"),
                "operation not confirmed; refresh target and permissions" => {
                    Some("BRIDGE_REJECTED")
                }
                "connection closed; durable command retained"
                | "connection closed"
                | "not connected" => Some("CONNECTION_CLOSED"),
                "request timed out; reconnect and query command status" => Some("STATUS_REQUIRED"),
                _ => None,
            })
            .unwrap_or("NATIVE_OPERATION_FAILED");
        let _ = env.throw_new("java/lang/IllegalStateException", code);
    }
    #[no_mangle]
    pub extern "system" fn Java_com_islemind_app_DesktopLinkNative_nativeGenerateRecord(
        mut env: JNIEnv,
        _class: JClass,
    ) -> jbyteArray {
        let result = (|| {
            let record = Phone::generate_record()?;
            Ok::<_, anyhow::Error>(env.byte_array_from_slice(&record)?.into_raw())
        })();
        match result {
            Ok(value) => value,
            Err(error) => {
                fail(&mut env, &error);
                std::ptr::null_mut()
            }
        }
    }
    #[no_mangle]
    pub extern "system" fn Java_com_islemind_app_DesktopLinkNative_nativeOpen(
        mut env: JNIEnv,
        _class: JClass,
        directory: JString,
        record: JByteArray,
    ) -> jlong {
        let result = (|| {
            let directory: String = env.get_string(&directory)?.into();
            let record = Zeroizing::new(env.convert_byte_array(record)?);
            let _entered = RUNTIME.enter();
            let phone = Phone::open(Path::new(&directory), &record)?;
            let handle = NEXT.fetch_add(1, Ordering::Relaxed);
            let mut phones = PHONES.lock().unwrap();
            anyhow::ensure!(phones.is_empty(), "one native owner per app process");
            phones.insert(handle, phone);
            Ok::<_, anyhow::Error>(handle)
        })();
        match result {
            Ok(value) => value,
            Err(error) => {
                fail(&mut env, &error);
                0
            }
        }
    }
    #[no_mangle]
    pub extern "system" fn Java_com_islemind_app_DesktopLinkNative_nativeExecute(
        mut env: JNIEnv,
        _class: JClass,
        handle: jlong,
        input: JString,
    ) -> jstring {
        let result = (|| {
            let input: String = env.get_string(&input)?.into();
            anyhow::ensure!(input.len() <= 64 * 1024, "native intent bound");
            let action: Action = serde_json::from_str(&input)?;
            let phone = phone(handle)?;
            let value = RUNTIME.block_on(phone.execute(action))?;
            Ok::<_, anyhow::Error>(env.new_string(serde_json::to_string(&value)?)?.into_raw())
        })();
        match result {
            Ok(value) => value,
            Err(error) => {
                fail(&mut env, &error);
                std::ptr::null_mut()
            }
        }
    }
    #[no_mangle]
    pub extern "system" fn Java_com_islemind_app_DesktopLinkNative_nativeScan(
        mut env: JNIEnv,
        _class: JClass,
        handle: jlong,
        qr: JString,
    ) -> jstring {
        let result = (|| {
            let input = Zeroizing::new(String::from(env.get_string(&qr)?));
            let phone = phone(handle)?;
            let sas = RUNTIME.block_on(phone.scan_pairing(&input))?;
            Ok::<_, anyhow::Error>(env.new_string(sas)?.into_raw())
        })();
        match result {
            Ok(value) => value,
            Err(error) => {
                // Only fixed stage codes cross JNI. Never expose a library error,
                // QR, endpoint, key, request body or database path to JavaScript.
                let code = match error.to_string().as_str() {
                    "PAIR_TRANSPORT" => "PAIR_TRANSPORT",
                    "PAIR_HELLO_SEND" => "PAIR_HELLO_SEND",
                    "PAIR_HELLO_RECEIVE" => "PAIR_HELLO_RECEIVE",
                    "PAIR_ENDPOINT" => "PAIR_ENDPOINT",
                    _ => "PAIR_BEGIN",
                };
                let _ = env.throw_new("java/lang/IllegalStateException", code);
                std::ptr::null_mut()
            }
        }
    }
    #[no_mangle]
    pub extern "system" fn Java_com_islemind_app_DesktopLinkNative_nativeStageRelay(
        mut env: JNIEnv,
        _class: JClass,
        handle: jlong,
        device: JString,
        endpoint: JString,
        ticket: JString,
    ) -> jstring {
        let result = (|| {
            let device: String = env.get_string(&device)?.into();
            let endpoint: String = env.get_string(&endpoint)?.into();
            let ticket: String = env.get_string(&ticket)?.into();
            let route = phone(handle)?.stage_relay_route(&device, &endpoint, ticket)?;
            Ok::<_, anyhow::Error>(env.new_string(route)?.into_raw())
        })();
        match result {
            Ok(value) => value,
            Err(error) => {
                fail(&mut env, &error);
                std::ptr::null_mut()
            }
        }
    }
    #[no_mangle]
    pub extern "system" fn Java_com_islemind_app_DesktopLinkNative_nativeClose(
        _env: JNIEnv,
        _class: JClass,
        handle: jlong,
    ) {
        if let Some(phone) = PHONES.lock().unwrap().remove(&handle) {
            phone.disconnect();
        }
    }
}
