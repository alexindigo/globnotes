// SPDX-License-Identifier: LGPL-3.0-only

<template>
  <div
    ref="wrapper"
    class="milkdown-frame flex min-h-0 flex-1 flex-col overflow-hidden"
  >
    <WysiwygToolbar
      ref="toolbar"
      :innerRef="inner"
      :activeState="activeState"
    />
    <div class="wysiwyg-scroll toastui-editor-contents min-h-0 flex-1 overflow-y-auto">
      <MilkdownProvider>
        <WysiwygEditorInner
          ref="inner"
          :initialValue="acknowledgedValue ?? initialValue"
          :addImageBlobHook="addImageBlobHook"
          @change="onChange"
          @activeChange="onActiveChange"
        />
      </MilkdownProvider>
    </div>
  </div>
</template>

<script setup>
import { MilkdownProvider } from "@milkdown/vue";
import { onBeforeUnmount, onMounted, ref } from "vue";

import { subscribe } from "../bus/index.js";
import { wysiwygToolbarActionMap } from "../wysiwygEditorActions.js";
import { isActionAvailable } from "../modalState.js";
import { mountEditor, RICH_ACTIONS } from "../mountedEditor.js";
import WysiwygEditorInner from "./WysiwygEditorInner.vue";
import WysiwygToolbar from "./WysiwygToolbar.vue";

defineProps({
  initialValue: String,
  addImageBlobHook: Function,
});

const emit = defineEmits(["change"]);

const wrapper = ref();
const inner = ref();
const toolbar = ref();
const activeState = ref({});
const acknowledgedValue = ref(null);
let actionUnsubs = [];

onBeforeUnmount(() => {
  actionUnsubs.forEach((fn) => fn());
  actionUnsubs = [];
});

function onChange() {
  emit("change");
  toolbar.value?.refreshActive();
}

function onActiveChange(payload) {
  activeState.value = payload ?? {};
}

onMounted(() => {
  // The wrapper owns the toolbar, so editor:insert-link lands here: open
  // the link popover (prefilled from any link at the selection).
  actionUnsubs = Object.entries(wysiwygToolbarActionMap).map(([topic, method]) =>
    subscribe(topic, () => {
      if (isActionAvailable(topic)) toolbar.value?.[method]?.();
    }));
  actionUnsubs.push(mountEditor(RICH_ACTIONS));
});

function getMarkdown() {
  return inner.value?.getMarkdown() ?? "";
}

function getSnapshot() {
  return inner.value?.getSnapshot() ?? { ready: false };
}

function setMarkdown(markdownText) {
  acknowledgedValue.value = markdownText;
  inner.value?.setMarkdown(markdownText);
}

function applyAcknowledgement(text) {
  acknowledgedValue.value = text;
  return inner.value ? inner.value.applyAcknowledgement(text) : true;
}

function isWysiwygMode() {
  return true;
}

defineExpose({ getMarkdown, getSnapshot, applyAcknowledgement, setMarkdown, isWysiwygMode });
</script>

<style>
@import "prosemirror-view/style/prosemirror.css";

/* Visible editor frame so the edit surface reads as a bounded box. */
.milkdown-frame {
  border: 1px solid rgb(var(--theme-border));
  border-radius: 8px;
  background-color: rgb(var(--theme-background));
}
.wysiwyg-scroll {
  padding: 12px 16px;
}
/* Minimal Milkdown/ProseMirror chrome; content styles come from the shared
   stylesheet, through the writing area's .toastui-editor-contents. */
.milkdown-frame .ProseMirror {
  outline: none;
  min-height: 100%;
  /* Keeps spaces like the library's break-spaces, but starts no line with one. */
  white-space: pre-wrap;
}
.milkdown-frame .ProseMirror-focused {
  outline: none;
}
.ProseMirror-selectednode {
  outline-color: rgb(var(--theme-brand));
}
</style>
