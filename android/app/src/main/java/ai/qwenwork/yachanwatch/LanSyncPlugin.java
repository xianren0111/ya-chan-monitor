package ai.qwenwork.yachanwatch;

import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

import java.io.BufferedInputStream;
import java.io.ByteArrayOutputStream;
import java.io.InputStream;
import java.net.DatagramPacket;
import java.net.DatagramSocket;
import java.net.Inet4Address;
import java.net.InetAddress;
import java.net.InetSocketAddress;
import java.net.InterfaceAddress;
import java.net.NetworkInterface;
import java.net.Socket;
import java.net.SocketTimeoutException;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.Collections;
import java.util.HashSet;
import java.util.List;
import java.util.Set;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

@CapacitorPlugin(name = "LanSync")
public final class LanSyncPlugin extends Plugin {
    private static final int DISCOVERY_PORT = 8792;
    private static final int MAX_BYTES = 3 * 1024 * 1024;
    private final ExecutorService executor = Executors.newSingleThreadExecutor();

    private static List<InterfaceAddress> localAddresses() throws Exception {
        List<InterfaceAddress> addresses = new ArrayList<>();
        for (NetworkInterface network : Collections.list(NetworkInterface.getNetworkInterfaces())) {
            if (!network.isUp() || network.isLoopback()) continue;
            for (InterfaceAddress address : network.getInterfaceAddresses()) {
                if (address.getAddress() instanceof Inet4Address && address.getBroadcast() != null
                        && address.getNetworkPrefixLength() > 0) addresses.add(address);
            }
        }
        return addresses;
    }

    private static boolean isLocal(InetAddress peer, List<InterfaceAddress> addresses) {
        if (!(peer instanceof Inet4Address)) return false;
        byte[] remote = peer.getAddress();
        for (InterfaceAddress address : addresses) {
            byte[] local = address.getAddress().getAddress();
            int bits = address.getNetworkPrefixLength();
            boolean match = true;
            for (int i = 0; i < 4; i++) {
                int count = Math.max(0, Math.min(8, bits - 8 * i));
                int mask = count == 0 ? 0 : (0xff << (8 - count)) & 0xff;
                if (((local[i] & 0xff) & mask) != ((remote[i] & 0xff) & mask)) {
                    match = false;
                    break;
                }
            }
            if (match) return true;
        }
        return false;
    }

    @PluginMethod
    public void discover(PluginCall call) {
        executor.execute(() -> {
            try {
                List<InterfaceAddress> addresses = localAddresses();
                if (addresses.isEmpty()) throw new IllegalStateException("No local IPv4 network is available");
                JSArray found = new JSArray();
                Set<String> seen = new HashSet<>();
                byte[] query = "yachan-sync-discover-v1".getBytes(StandardCharsets.UTF_8);
                try (DatagramSocket socket = new DatagramSocket()) {
                    socket.setBroadcast(true);
                    for (InterfaceAddress address : addresses) {
                        socket.send(new DatagramPacket(query, query.length, address.getBroadcast(), DISCOVERY_PORT));
                    }
                    long deadline = System.currentTimeMillis() + 1500;
                    while (System.currentTimeMillis() < deadline && seen.size() < 32) {
                        socket.setSoTimeout((int) Math.max(1, deadline - System.currentTimeMillis()));
                        byte[] bytes = new byte[128];
                        DatagramPacket packet = new DatagramPacket(bytes, bytes.length);
                        try {
                            socket.receive(packet);
                        } catch (SocketTimeoutException timeout) {
                            break;
                        }
                        if (!isLocal(packet.getAddress(), addresses)) continue;
                        String response = new String(packet.getData(), packet.getOffset(), packet.getLength(), StandardCharsets.UTF_8);
                        if (!response.matches("yachan-sync-v1:[0-9]{1,5}")) continue;
                        int port = Integer.parseInt(response.substring("yachan-sync-v1:".length()));
                        if (port < 1 || port > 65535) continue;
                        String host = packet.getAddress().getHostAddress();
                        if (seen.add(host + ":" + port)) found.put(new JSObject().put("host", host).put("port", port));
                    }
                }
                call.resolve(new JSObject().put("peers", found));
            } catch (Exception error) {
                call.reject("Local discovery failed: " + error.getMessage(), error);
            }
        });
    }

    @PluginMethod
    public void exchange(PluginCall call) {
        String host = call.getString("host", "");
        Integer port = call.getInt("port");
        String envelope = call.getString("envelope", "");
        if (!host.matches("[0-9]{1,3}(\\.[0-9]{1,3}){3}") || port == null || port < 1 || port > 65535
                || envelope.isEmpty() || envelope.contains("\n") || envelope.getBytes(StandardCharsets.UTF_8).length > MAX_BYTES) {
            call.reject("Invalid local sync request");
            return;
        }
        executor.execute(() -> {
            try {
                InetAddress address = InetAddress.getByName(host);
                if (!isLocal(address, localAddresses())) throw new IllegalArgumentException("Peer is not on the local network");
                try (Socket socket = new Socket()) {
                    socket.connect(new InetSocketAddress(address, port), 3000);
                    socket.setSoTimeout(15000);
                    socket.getOutputStream().write((envelope + "\n").getBytes(StandardCharsets.UTF_8));
                    socket.getOutputStream().flush();
                    InputStream input = new BufferedInputStream(socket.getInputStream());
                    ByteArrayOutputStream result = new ByteArrayOutputStream();
                    int next;
                    while ((next = input.read()) != -1 && next != '\n') {
                        if (result.size() >= MAX_BYTES) throw new IllegalStateException("Sync response is too large");
                        result.write(next);
                    }
                    if (next != '\n') throw new IllegalStateException("Incomplete sync response");
                    call.resolve(new JSObject().put("envelope", result.toString("UTF-8")));
                }
            } catch (Exception error) {
                call.reject("Local sync failed: " + error.getMessage(), error);
            }
        });
    }

    @Override
    protected void handleOnDestroy() {
        executor.shutdownNow();
    }
}
