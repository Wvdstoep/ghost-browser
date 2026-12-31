package engineer.myapp.gb.litertlm;

import com.google.ai.edge.litertlm.*;
import java.util.*;

/** One loaded .litertlm model. Tools are described as JSON and never run here: the caller runs them and hands the result back. */
public final class GemmaEngine implements AutoCloseable {
    /** What the model said: tool calls (name + arguments), or plain text when there are none. */
    public static final class Reply {
        public final String text;
        public final List<String> names = new ArrayList<>();
        public final List<Map<String, Object>> args = new ArrayList<>();
        Reply(String text) { this.text = text; }
    }

    private final Engine engine;
    /** "GPU" or "CPU": what the model really runs on. */
    public final String backend;

    private GemmaEngine(Engine e, String backend) { this.engine = e; this.backend = backend; }

    /** Load the model; throws when this backend cannot run it, so the caller can try the other one. */
    public static GemmaEngine load(String path, boolean gpu, int maxTokens, String cacheDir) {
        Backend b = gpu ? new Backend.GPU() : new Backend.CPU();
        Engine e = new Engine(new EngineConfig(path, b, null, null, maxTokens, null, cacheDir));
        try { e.initialize(); } catch (RuntimeException x) { try { e.close(); } catch (RuntimeException ignored) { } throw x; }
        return new GemmaEngine(e, gpu ? "GPU" : "CPU");
    }

    public Chat chat(String system, List<String> toolsJson, int maxAnswer) {
        List<ToolProvider> tools = new ArrayList<>();
        for (String t : toolsJson) tools.add(ToolKt.tool(new OpenApiTool() {
            @Override public String getToolDescriptionJsonString() { return t; }
            @Override public String execute(String args) { return "{}"; }
        }));
        // top-k 1: the most likely token every time, the way the job test judged the model.
        SamplerConfig greedy = new SamplerConfig(1, 1.0, 1.0, 0);
        ConversationConfig c = new ConversationConfig(Contents.Companion.of(system), Collections.emptyList(), tools, greedy,
            false, null, Collections.emptyMap(), null, false, maxAnswer);
        return new Chat(engine.createConversation(c));
    }

    @Override public void close() { engine.close(); }

    public static final class Chat implements AutoCloseable {
        private final Conversation c;
        private Chat(Conversation c) { this.c = c; }

        public Reply say(String text) { return read(c.sendMessage(text)); }

        public Reply toolResult(String name, String result) {
            return read(c.sendMessage(Message.Companion.tool(Contents.Companion.of(Collections.singletonList(new Content.ToolResponse(name, result))))));
        }

        /** Tokens the conversation holds so far. */
        public int tokens() { return c.getTokenCount(); }

        public void cancel() { c.cancelProcess(); }

        @Override public void close() { c.close(); }

        private static Reply read(Message m) {
            StringBuilder s = new StringBuilder();
            for (Content x : m.getContents().getContents()) if (x instanceof Content.Text) s.append(((Content.Text) x).getText());
            Reply r = new Reply(s.toString());
            for (ToolCall t : m.getToolCalls()) { r.names.add(t.getName()); r.args.add(new LinkedHashMap<>(t.getArguments())); }
            return r;
        }
    }
}
