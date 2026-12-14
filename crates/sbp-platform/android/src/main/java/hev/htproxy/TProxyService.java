package hev.htproxy;

/** JNI contract provided by the pinned hev-socks5-tunnel library. */
public final class TProxyService {
    private TProxyService() {}
    public static native boolean TProxyStartService(String configurationPath, int descriptor);
    public static native boolean TProxyStopService();
    public static native boolean TProxyIsRunning();
    public static native long[] TProxyGetStats();
    static { System.loadLibrary("hev-socks5-tunnel"); }
}
