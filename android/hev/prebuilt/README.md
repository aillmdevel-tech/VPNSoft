The arm64-v8a library is built from upstream [hev-socks5-tunnel 2.20.0](https://github.com/heiher/hev-socks5-tunnel/tree/75dbc1e9ace6c70d3d1b94df7c283efe1de7effc) with its pinned submodules and Android NDK r28c.

To build, place the recursive checkout under `jni` and run the following in its parent directory.

```sh
ndk-build NDK_PROJECT_PATH=. APP_BUILD_SCRIPT=jni/Android.mk NDK_APPLICATION_MK=jni/Application.mk APP_ABI=arm64-v8a APP_PLATFORM=android-28
```

Bundled library SHA-256: `0277dcb5115c6619a7cc2b4a831ef837de6faf51c3d206657acc0fe6c85ca546`.
